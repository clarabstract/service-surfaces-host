import type { IncomingMessage, ServerResponse } from 'node:http';
import { MASKED_MESSAGE, errorDetails, type Logger } from 'graphql-command-runner';
import { logAuthenticateFailure, type Authenticate, type AuthenticateResult } from 'jwt-tenant-auth';
import { answerAndClose, hasBody, headersOf, requestPath, takeRequestInTurn } from 'node-http-refusal';
import type { LoginDiscovery } from './login-discovery.ts';

/** A surface as the router sees it: the one path it answers, and its handler. */
export interface Mount {
  readonly path: string;
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

const JSON_TYPE = { 'content-type': 'application/json' };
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
    answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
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
    // At warn and at most once per 30 s for a token whose issuer keys can't be fetched (anyone can forge one).
    logAuthenticateFailure(logger, error, { method: req.method, path: requestPath(req.url) });
    answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
    return;
  }
  if (result?.ok === true) {
    answerAndClose(req, res, found?.status ?? 404, found?.headers);
    return;
  }
  const status = result?.ok === false ? REFUSAL_STATUS[result.outcome] : undefined;
  if (status === undefined || typeof result.message !== 'string') {
    logger.error('authenticate returned something that is neither a caller nor a refusal');
    answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
    return;
  }
  answerAndClose(req, res, status, { ...JSON_TYPE, ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) }, JSON.stringify({ message: result.message }));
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
        answerAndClose(req, res, 200, JSON_TYPE, discovery.body);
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
