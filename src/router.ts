import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerResponse } from 'node:http2';
import { constants } from 'node:http2';
import type { Surface } from 'graphql-command-runner';
import { callerOrRefusal, type FailureLogger, type TokenCheck } from 'jwt-tenant-auth';
import { answerAndClose, hasBody, headersOf, requestPath, takeRequestInTurn } from 'node-http-refusal';
import { fixedCode, requestFailure } from './failure-record.ts';
import type { LoginDiscovery } from './login-discovery.ts';
import { answeredWithoutToken } from './tokenless-calls.ts';

/** A request listener, for both `request` and `checkContinue`, of either protocol's server. */
export type Route = (req: IncomingMessage, res: ServerResponse) => void;

/**
 * A surface as the router sees it, or the admin UI, whose `surface` is null:
 * the one `path` it answers, or a `pathPrefix` (ending with `/`) for every path under
 * it, and its handler.
 */
export type Mount = { readonly surface: Surface | null; readonly handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> } & (
  | { readonly path: string }
  | { readonly pathPrefix: string }
);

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
const bodyOf = (message: string): string => JSON.stringify({ message });
const INTERNAL_BODY = bodyOf('Unexpected error.');
const REFUSAL_STATUS = { unauthenticated: 401, badInput: 400, tenantNotNamed: 400, notAllowed: 403 } as const;
/** The most bytes a refusal's body may hold: what a stranger's request can make the service send. */
const MAX_REFUSAL_BODY_BYTES = 1024;

/** Ends a request that came once the service was closing, unanswered. Over HTTP/2 the client is told it may try elsewhere. */
function turnAway(req: IncomingMessage, res: ServerResponse): void {
  if (req.httpVersionMajor === 2) (res as unknown as Http2ServerResponse).stream.close(constants.NGHTTP2_REFUSED_STREAM);
  else req.socket.destroy();
}

/**
 * The request listener. It only routes: the login discovery document (GET or
 * HEAD, the one thing the host itself serves without a token), each surface by its exact path
 * or prefix, and for anything else the token check's refusal, or a 404 for a
 * caller. It reads no body, sends no `100 Continue` (a surface does, once it
 * has checked the token) and takes each request on an HTTP/1.1 connection in
 * turn, none after a refusal.
 */
export function createRouter(options: {
  readonly mounts: readonly Mount[];
  readonly discovery: LoginDiscovery | null;
  readonly tokenCheck: Pick<TokenCheck, 'authenticate'>;
  readonly logger: FailureLogger;
  /** Whether the service is closing, and so takes no more calls. */
  readonly closing?: () => boolean;
}): Route {
  const { mounts, discovery, tokenCheck, logger, closing = () => false } = options;
  const problems = overlaps(mounts, discovery);
  if (problems.length) throw new TypeError(`The router can't route these surfaces: ${problems.join('; ')}`);

  /** Answers a generic 500 if nothing has been sent yet, or cuts the answer off if something has. */
  function failed(req: IncomingMessage, res: ServerResponse, surface: Surface | null, error: unknown): void {
    logger.error('a request failed outside any operation', { ...requestFailure(surface, error) });
    try {
      // It destroys the response itself when an answer has been started.
      answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
    } catch {
      res.destroy();
    }
  }

  /** A request nothing serves: the same refusal whatever it names, and a 404 for a caller. */
  async function refuseOrNotFound(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const result = await callerOrRefusal(() => tokenCheck.authenticate(headersOf(req)), logger);
    if (result.ok) return answerAndClose(req, res, 404);
    if (result.outcome === 'internal') return answerAndClose(req, res, 500, JSON_TYPE, INTERNAL_BODY);
    const status = REFUSAL_STATUS[result.outcome];
    const body = bodyOf(result.message);
    answerAndClose(
      req,
      res,
      status,
      { ...JSON_TYPE, ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) },
      Buffer.byteLength(body) <= MAX_REFUSAL_BODY_BYTES ? body : bodyOf('A valid bearer token is required.'),
    );
  }

  function serveDiscovery(req: IncomingMessage, res: ServerResponse, { body }: LoginDiscovery): void {
    answeredWithoutToken();
    // The host never reads a body: it closes rather than drain one. An HTTP/2 request can carry one that no header
    // states, and there closing ends only a stream that is still open.
    if (hasBody(req) || req.httpVersionMajor === 2) return answerAndClose(req, res, 200, JSON_TYPE, body);
    res.writeHead(200, { ...JSON_TYPE, 'content-length': String(Buffer.byteLength(body)) });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  return function route(req, res) {
    // Unheard stream errors would reach the process. A client that goes away is no fault of the service.
    const streamFailed = (error: unknown) => {
      const code = fixedCode(error);
      if (code !== 'ECONNRESET' && code !== 'EPIPE') logger.warn('a request ended in an error on its connection', { code });
    };
    req.on('error', streamFailed);
    res.on('error', streamFailed);

    const path = requestPath(req.url);
    // No two mounts claim one path, so the first that claims it is the only one.
    const mount = path === null ? undefined : mounts.find((m) => claims(m, path));
    const dispatch = (): void | Promise<void> => {
      if (closing()) return turnAway(req, res);
      if (mount) return mount.handle(req, res);
      if (discovery && path === discovery.path && (req.method === 'GET' || req.method === 'HEAD')) return serveDiscovery(req, res, discovery);
      return refuseOrNotFound(req, res);
    };
    const surface = mount?.surface ?? null;
    try {
      const handled = takeRequestInTurn(req, res, dispatch);
      if (handled) handled.then(undefined, (error: unknown) => failed(req, res, surface, error));
    } catch (error) {
      failed(req, res, surface, error);
    }
  };
}
