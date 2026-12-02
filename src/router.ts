import type { IncomingMessage, ServerResponse } from 'node:http';
import { MASKED_MESSAGE, type Logger } from 'graphql-command-runner';
import { assertConnectionInternals, closeConnectionAfterAnswer, logAuthenticateFailure, takeRequestInTurn } from 'graphql-surface';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import type { LoginDiscovery } from './login-discovery.ts';

/** A surface as the router sees it: the one path it answers, and its handler. */
export interface Mount {
  readonly path: string;
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

/** The token check's `authenticate`. The router calls it only for requests no surface serves. */
export type Authenticate = (headers: RequestHeaders) => Promise<AuthenticateResult>;

/**
 * The path of a request target, compared exactly and case-sensitively with
 * the mounted paths: nothing is decoded or normalised, so `/%67raphql`,
 * `//graphql`, `/graphql/` and `/GRAPHQL` match nothing. Only origin-form
 * targets (starting with `/`) are routed; an absolute-form target
 * (`http://host/graphql`) or `*` gets null and so is served by no surface.
 */
export function requestPath(target: string | undefined): string | null {
  if (typeof target !== 'string' || target[0] !== '/') return null;
  const query = target.indexOf('?');
  return query === -1 ? target : target.slice(0, query);
}

function hasBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

export function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  const code = (error as { code?: unknown }).code;
  if (code !== undefined) out['code'] = code;
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}

/** A Node request's headers as the token check reads them: by name, any case. */
function headersOf(req: IncomingMessage): RequestHeaders {
  return {
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

/**
 * Writes a short JSON answer that closes the connection, with the bounded
 * discard, so it reaches a client still sending a body and nothing more is
 * taken from the connection.
 */
function answerAndClose(req: IncomingMessage, res: ServerResponse, status: number, body: string | null, headers: Record<string, string> = {}): void {
  closeConnectionAfterAnswer(req);
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const bytes = body === null ? 0 : Buffer.byteLength(body);
  res.writeHead(status, {
    ...(body === null ? {} : { 'content-type': 'application/json' }),
    ...headers,
    'content-length': String(bytes),
    connection: 'close',
  });
  res.end(req.method === 'HEAD' || body === null ? undefined : body);
}

const INTERNAL_BODY = JSON.stringify({ message: MASKED_MESSAGE });

/** Answers a generic 500 if nothing has been sent yet, or drops the connection if something has. */
function failed(req: IncomingMessage, res: ServerResponse, error: unknown, logger: Logger): void {
  logger.error('request failed outside an operation', {
    method: req.method,
    path: requestPath(req.url),
    error: errorDetails(error),
  });
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  try {
    answerAndClose(req, res, 500, INTERNAL_BODY);
  } catch {
    res.destroy();
  }
}

const REFUSAL_STATUS = { unauthenticated: 401, badInput: 400, notAllowed: 403 } as const;

/**
 * A request no surface serves. Without a valid token it gets the token
 * check's refusal, the same whatever it names; with one, a 404 (or `found`,
 * for a path that exists but not for this method).
 */
async function refuseOrNotFound(
  req: IncomingMessage,
  res: ServerResponse,
  authenticate: Authenticate,
  logger: Logger,
  found?: { status: number; headers: Record<string, string> },
): Promise<void> {
  let result: AuthenticateResult;
  try {
    result = await authenticate(headersOf(req));
  } catch (error) {
    // At warn and at most once per issuer per 30 s for a token whose issuer keys can't be fetched (anyone can forge one).
    logAuthenticateFailure(logger, error, headersOf(req).get('authorization'), { method: req.method, path: requestPath(req.url) });
    answerAndClose(req, res, 500, INTERNAL_BODY);
    return;
  }
  if (result?.ok === true) {
    answerAndClose(req, res, found?.status ?? 404, null, found?.headers ?? {});
    return;
  }
  const status = result?.ok === false ? REFUSAL_STATUS[result.outcome] : undefined;
  if (status === undefined || typeof result.message !== 'string') {
    logger.error('authenticate returned something that is neither a caller nor a refusal');
    answerAndClose(req, res, 500, INTERNAL_BODY);
    return;
  }
  answerAndClose(req, res, status, JSON.stringify({ message: result.message }), status === 401 ? { 'www-authenticate': 'Bearer' } : {});
}

/**
 * The request listener, for both `request` and `checkContinue`. It only
 * routes: the login discovery document (GET or HEAD, the one thing served
 * without a token), each switched-on surface by its exact path, and for
 * anything else the token check's refusal, or a 404 with a valid token. It
 * reads no body, sends no `100 Continue` (a surface does, once it has
 * checked the token) and takes each request on a connection in turn, none
 * after a refusal.
 */
export function createRouter(options: { mounts: readonly Mount[]; discovery: LoginDiscovery | null; authenticate: Authenticate; logger: Logger }) {
  // Fails loudly on a Node that lacks what the bounded discard relies on.
  assertConnectionInternals();
  const { discovery, authenticate, logger } = options;
  const mounts = new Map<string, Mount>(options.mounts.map((mount) => [mount.path, mount]));

  function dispatch(req: IncomingMessage, res: ServerResponse): void | Promise<void> {
    const path = requestPath(req.url);
    if (path !== null && discovery && path === discovery.path) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return refuseOrNotFound(req, res, authenticate, logger, { status: 405, headers: { allow: 'GET, HEAD' } });
      }
      if (hasBody(req)) {
        // The router never reads a body: close rather than drain it.
        answerAndClose(req, res, 200, discovery.body);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(discovery.body)) });
      res.end(req.method === 'HEAD' ? undefined : discovery.body);
      return;
    }
    const mount = path === null ? undefined : mounts.get(path);
    if (!mount) return refuseOrNotFound(req, res, authenticate, logger);
    return mount.handle(req, res);
  }

  return function route(req: IncomingMessage, res: ServerResponse): void {
    // Unheard stream errors would crash the process.
    req.on('error', (error) => logger.warn('request stream failed', { error: errorDetails(error) }));
    res.on('error', (error) => logger.warn('response stream failed', { error: errorDetails(error) }));
    try {
      const handled = takeRequestInTurn(req, res, () => dispatch(req, res));
      if (handled && typeof (handled as Promise<void>).then === 'function') {
        (handled as Promise<void>).then(undefined, (error: unknown) => failed(req, res, error, logger));
      }
    } catch (error) {
      failed(req, res, error, logger);
    }
  };
}
