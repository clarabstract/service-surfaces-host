import type { IncomingMessage, ServerResponse } from 'node:http';
import { MASKED_MESSAGE, errorDetails, type Logger } from 'graphql-command-runner';
import { callerOrRefusal, type Authenticate } from 'jwt-tenant-auth';
import { answerAndClose, hasBody, headersOf, requestPath, takeRequestInTurn } from 'node-http-refusal';
import type { LoginDiscovery } from './login-discovery.ts';

type Handle = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/**
 * A surface as the router sees it, in the shape each surface gives: the one
 * `path` it answers, or a `pathPrefix` (ending with `/`) for every path under
 * it, and its handler. A surface mounted by prefix checks the token before
 * telling those paths apart, so a caller without one can't learn which exist.
 */
export type Mount = { readonly path: string; readonly handle: Handle } | { readonly pathPrefix: string; readonly handle: Handle };

const pathOf = (mount: Mount): string => ('pathPrefix' in mount ? mount.pathPrefix : mount.path);

/** Whether a mount answers this path. */
function claims(mount: Mount, path: string): boolean {
  return 'pathPrefix' in mount ? path.startsWith(mount.pathPrefix) : path === mount.path;
}

/** Two mounts, or a mount and the discovery document, that would claim the same path. */
function overlaps(mounts: readonly Mount[], discovery: LoginDiscovery | null): string[] {
  const problems: string[] = [];
  for (const [i, mount] of mounts.entries()) {
    if ('pathPrefix' in mount && !mount.pathPrefix.endsWith('/')) problems.push(`the prefix ${mount.pathPrefix} must end with /`);
    if (discovery && claims(mount, discovery.path)) problems.push(`${pathOf(mount)} would take the login discovery document's path`);
    for (const other of mounts.slice(i + 1)) {
      if (claims(mount, pathOf(other)) || claims(other, pathOf(mount))) problems.push(`${pathOf(mount)} and ${pathOf(other)} overlap`);
    }
  }
  return problems;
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
  // A token whose issuer keys can't be fetched (anyone can forge one) is logged at warn, at most once per 30 s.
  const result = await callerOrRefusal(() => authenticate(headersOf(req)), logger, { method: req.method, path: requestPath(req.url) });
  if (result.ok) answerAndClose(req, res, found?.status ?? 404, found?.headers);
  else if (result.outcome === 'internal') answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
  else {
    const status = REFUSAL_STATUS[result.outcome];
    answerAndClose(req, res, status, { ...JSON_TYPE, ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) }, JSON.stringify({ message: result.message }));
  }
}

/**
 * The request listener, for both `request` and `checkContinue`. It only
 * routes: the login discovery document (GET or HEAD, the one thing served
 * without a token), each switched-on surface by its exact path or prefix, and for
 * anything else the token check's refusal, or a 404 with a valid token. It
 * reads no body, sends no `100 Continue` (a surface does, once it has
 * checked the token) and takes each request on a connection in turn, none
 * after a refusal.
 */
export function createRouter(options: { mounts: readonly Mount[]; discovery: LoginDiscovery | null; authenticate: Authenticate; logger: Logger }) {
  const { discovery, authenticate, logger } = options;
  const problems = overlaps(options.mounts, discovery);
  if (problems.length) throw new TypeError(`The router can't route these surfaces: ${problems.join('; ')}`);
  // No two mounts claim one path, so the first that claims it is the only one.
  const mountFor = (path: string) => options.mounts.find((mount) => claims(mount, path));

  function dispatch(req: IncomingMessage, res: ServerResponse): void | Promise<void> {
    const path = requestPath(req.url);
    if (path !== null && discovery && path === discovery.path) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return refuseOrNotFound(req, res, authenticate, logger, { status: 405, headers: { allow: 'GET, HEAD' } });
      }
      // The router never reads a body: close rather than drain it. An HTTP/2 request can carry one that no header
      // states, and there closing ends only a stream that is still open.
      if (hasBody(req) || req.httpVersionMajor === 2) {
        answerAndClose(req, res, 200, JSON_TYPE, discovery.body);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(discovery.body)) });
      res.end(req.method === 'HEAD' ? undefined : discovery.body);
      return;
    }
    const mount = path === null ? undefined : mountFor(path);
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
