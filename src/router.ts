import type { IncomingMessage, ServerResponse } from 'node:http';
import { MASKED_MESSAGE, type Logger } from 'graphql-command-runner';
import type { LoginDiscovery } from './login-discovery.ts';

/** A surface as the router sees it: the one path it answers, and its handler. */
export interface Mount {
  readonly path: string;
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

/**
 * The path of a request target, compared exactly and case-sensitively with
 * the mounted paths: nothing is decoded or normalised, so `/%67raphql`,
 * `//graphql`, `/graphql/` and `/GRAPHQL` match nothing. Only origin-form
 * targets (starting with `/`) are routed; an absolute-form target
 * (`http://host/graphql`) or `*` gets null and so a 404.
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
    res.writeHead(500, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(INTERNAL_BODY)),
      connection: 'close',
    });
    res.end(INTERNAL_BODY);
  } catch {
    res.destroy();
  }
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-length': '0', connection: 'close' }).end();
}

function serveDiscovery(req: IncomingMessage, res: ServerResponse, discovery: LoginDiscovery): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-length': '0', connection: 'close' }).end();
    return;
  }
  // The router never reads a body: closing the connection keeps Node from
  // draining one that came with the request.
  res.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(discovery.body)),
    ...(hasBody(req) ? { connection: 'close' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : discovery.body);
}

/**
 * For a request that asked `Expect: 100-continue`: sends `100 Continue` only
 * when something starts reading the body, which a surface does only after its
 * token check has let the request through.
 */
export function continueWhenBodyIsRead(req: IncomingMessage, res: ServerResponse): void {
  const onListener = (event: string | symbol) => {
    if (event !== 'data' && event !== 'readable') return;
    req.off('newListener', onListener);
    if (!res.headersSent && !res.writableEnded) res.writeContinue();
  };
  req.on('newListener', onListener);
}

/**
 * The request listener. It only routes: the login discovery document, each
 * switched-on surface by its exact path, and a 404 with `Connection: close`
 * for anything else. It reads no body and checks no token.
 */
export function createRouter(options: { mounts: readonly Mount[]; discovery: LoginDiscovery | null; logger: Logger }) {
  const { discovery, logger } = options;
  const mounts = new Map<string, Mount>(options.mounts.map((mount) => [mount.path, mount]));
  return function route(req: IncomingMessage, res: ServerResponse): void {
    // Unheard stream errors would crash the process.
    req.on('error', (error) => logger.warn('request stream failed', { error: errorDetails(error) }));
    res.on('error', (error) => logger.warn('response stream failed', { error: errorDetails(error) }));
    try {
      const path = requestPath(req.url);
      if (path !== null && discovery && path === discovery.path) {
        serveDiscovery(req, res, discovery);
        return;
      }
      const mount = path === null ? undefined : mounts.get(path);
      if (!mount) {
        notFound(res);
        return;
      }
      const handled = mount.handle(req, res);
      if (handled && typeof (handled as Promise<void>).then === 'function') {
        (handled as Promise<void>).then(undefined, (error: unknown) => failed(req, res, error, logger));
      }
    } catch (error) {
      failed(req, res, error, logger);
    }
  };
}
