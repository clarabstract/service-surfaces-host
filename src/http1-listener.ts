import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import type { FailureLogger } from 'jwt-tenant-auth';
import { fixedCode } from './failure-record.ts';
import type { Listener } from './listener.ts';
import type { Route } from './router.ts';

/** How long a request's line and headers may take to arrive, on either protocol. */
export const HEADERS_TIMEOUT_MS = 10_000;
/** The most bytes of request line and headers, on either protocol. */
export const MAX_HEADER_BYTES = 16 * 1024;

/**
 * The Node server's options. Node's defaults leave some of these open, or let
 * a process-wide flag change them; each is set here so the service doesn't
 * depend on either.
 */
export const HTTP1_SERVER_OPTIONS = {
  headersTimeout: HEADERS_TIMEOUT_MS,
  // How often Node looks for requests past a timeout. Its default of 30 s would let one outlive it by that much.
  connectionsCheckingInterval: 1_000,
  // An idle kept-open connection is closed after 5 s, and not the further second newer Nodes add.
  keepAliveTimeout: 5_000,
  keepAliveTimeoutBuffer: 0,
  maxHeaderSize: MAX_HEADER_BYTES,
  insecureHTTPParser: false,
  // Without it Node keeps the first of two Authorization headers and drops the other. Joined, they are no token.
  joinDuplicateHeaders: true,
} satisfies http.ServerOptions & { keepAliveTimeoutBuffer: number };

/** The response Node has on a connection now, if any. Not public API: Node's own `clientError` example reads it too. */
const currentResponse = (socket: Duplex): ServerResponse | null | undefined => (socket as { _httpMessage?: ServerResponse | null })._httpMessage;

/**
 * Answers a request Node's parser refused (malformed, too large or too slow)
 * with a bare status, and closes the connection. Logs only its code: the raw
 * packet can hold a token.
 */
function refuseRequest(error: Error & { code?: string }, socket: Duplex, logger: FailureLogger): void {
  const parserCode = typeof error.code === 'string' && /^HPE_[A-Z0-9_]+$/.test(error.code) ? error.code : null;
  const code = parserCode ?? fixedCode(error);
  if (code !== 'ECONNRESET' && code !== 'EPIPE') logger.warn('refused a request that was malformed or over a limit', { code });
  const current = currentResponse(socket);
  // An answer already begun, or one still owed to an earlier request, can't be followed or replaced by this one.
  if (code === 'ECONNRESET' || !socket.writable || (current && (current.headersSent || current.req.complete))) {
    socket.destroy();
    return;
  }
  const status =
    code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : '400 Bad Request';
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/** An HTTP/1.1 server for `route`, not yet listening. */
export function createHttp1Listener(route: Route, options: { readonly requestTimeoutMs: number; readonly logger: FailureLogger }): Listener {
  const { requestTimeoutMs, logger } = options;
  /** Every open connection, with the responses it still owes. */
  const connections = new Map<Socket, Set<ServerResponse>>();
  let stopping: Promise<void> | undefined;

  const onRequest: Route = (req, res) => {
    const socket = req.socket;
    const owed = connections.get(socket);
    owed?.add(res);
    res.once('close', () => {
      owed?.delete(res);
      if (stopping && owed?.size === 0) socket.destroy();
    });
    route(req, res);
  };
  const server = http.createServer(
    {
      ...HTTP1_SERVER_OPTIONS,
      requestTimeout: requestTimeoutMs,
      // Node refuses one longer than the request timeout.
      headersTimeout: Math.min(HEADERS_TIMEOUT_MS, requestTimeoutMs),
      connectionsCheckingInterval: Math.min(HTTP1_SERVER_OPTIONS.connectionsCheckingInterval, requestTimeoutMs),
    },
    onRequest,
  );
  // With listeners for these, Node answers none of them by itself: not `100 Continue`, not a 417 for any other
  // expectation. The request is routed like any other, so nothing is answered before its token is checked.
  server.on('checkContinue', onRequest);
  server.on('checkExpectation', onRequest);
  // A CONNECT comes with no response to answer on, and by default its connection is just dropped.
  server.on('connect', (req: IncomingMessage, socket: Duplex) => {
    socket.on('error', () => {});
    if (currentResponse(socket)) return void socket.destroy();
    const res = new http.ServerResponse(req);
    res.assignSocket(socket as Socket);
    // Node's parser has let go of this connection, so none of its timeouts covers it: it ends with the answer,
    // or once nothing has moved on it for as long as a request may take.
    (socket as Socket).setTimeout(requestTimeoutMs, () => socket.destroy());
    res.shouldKeepAlive = false;
    res.once('finish', () => (socket as Socket).destroySoon());
    onRequest(req, res as ServerResponse);
  });
  server.on('connection', (socket) => {
    connections.set(socket, new Set());
    socket.once('close', () => connections.delete(socket));
  });
  server.on('clientError', (error, socket) => refuseRequest(error, socket, logger));

  return {
    server,
    stop() {
      stopping ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const [socket, owed] of connections) {
          // Nothing asked, or not all of it: no call is under way.
          if (owed.size === 0) socket.destroy();
          // The connection closes with the answer.
          else for (const res of owed) if (!res.headersSent) res.shouldKeepAlive = false;
        }
      });
      return stopping;
    },
    cut() {
      for (const socket of connections.keys()) socket.destroy();
    },
  };
}
