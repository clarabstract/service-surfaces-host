import http2 from 'node:http2';
import type net from 'node:net';
import type { FailureLogger } from 'jwt-tenant-auth';
import { fixedCode } from './failure-record.ts';
import { HEADERS_TIMEOUT_MS, MAX_HEADER_BYTES } from './http1-listener.ts';
import type { Listener } from './listener.ts';
import type { Route } from './router.ts';
import { handleCall } from './tokenless-calls.ts';

/**
 * The Node HTTP/2 server's options. Node leaves the first two open. The rest
 * are Node 26's defaults, stated so that a later Node can't change a limit
 * this service relies on without anyone noticing.
 */
export const HTTP2_SERVER_OPTIONS = {
  settings: {
    // Past this many, a stream is refused in a way that says it can be retried, and the session kept.
    maxConcurrentStreams: 100,
    // Node holds a client to this only once the client has acknowledged it, hence `headerListSize` below.
    maxHeaderListSize: MAX_HEADER_BYTES,
  },
  // Megabytes one session may hold (streams, headers, queued frames) before Node refuses it more.
  maxSessionMemory: 10,
  maxHeaderListPairs: 128,
  // Invalid frames, and streams refused for the stream limit, that one session may send before Node closes it.
  maxSessionInvalidFrames: 1000,
  maxSessionRejectedStreams: 100,
  // Resets a client may send: a burst of 1000, then 33 a second.
  streamResetBurst: 1000,
  streamResetRate: 33,
} as const satisfies http2.ServerOptions;

/** How long a session may have no call open. */
export const IDLE_SESSION_MS = 30_000;
/** How long after the request timeout a call may still be open, whatever it is waiting for. */
export const CALL_GRACE_MS = 60_000;

/** How long a call without a valid token may go on once it is being answered: its client may not be reading. */
export const TOKENLESS_ANSWER_MS = 5000;

/** A header list's size as HTTP/2 counts it: each name and value, decoded, and 32 bytes for each pair (RFC 9113, 6.5.2). */
export function headerListSize(rawHeaders: readonly string[]): number {
  let size = (rawHeaders.length / 2) * 32;
  for (const text of rawHeaders) size += Buffer.byteLength(text, 'latin1');
  return size;
}

/**
 * An HTTP/2 server for `route`, not yet listening: cleartext, by prior
 * knowledge only. `http2.createServer` speaks nothing else: no TLS, no
 * HTTP/1.1, no Upgrade. Requests reach `route` as they do over HTTP/1.1,
 * through Node's compatibility API. Node's own server has none of the
 * timeouts its HTTP/1.1 server has, so they are here.
 */
export function createHttp2Listener(
  route: Route,
  options: {
    readonly requestTimeoutMs: number;
    readonly logger: FailureLogger;
    /** The four below are for tests: the constants above when left out. */
    readonly headersTimeoutMs?: number;
    readonly idleSessionMs?: number;
    readonly callGraceMs?: number;
    readonly tokenlessAnswerMs?: number;
  },
): Listener {
  const { requestTimeoutMs, logger, idleSessionMs = IDLE_SESSION_MS, callGraceMs = CALL_GRACE_MS, tokenlessAnswerMs = TOKENLESS_ANSWER_MS } = options;
  const headersTimeoutMs = Math.min(options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS, requestTimeoutMs);
  const server = http2.createServer(HTTP2_SERVER_OPTIONS);
  /** Every session whose connection is open, with its connection, its open streams and the timer that runs while it has none. */
  const sessions = new Map<
    http2.ServerHttp2Session,
    { readonly socket: net.Socket; readonly streams: Set<http2.ServerHttp2Stream>; timer: NodeJS.Timeout | undefined }
  >();
  let stopping: Promise<void> | undefined;

  /** Resets a call, and lets go of what Node holds of its body: Node keeps a stream whose paused request has some left. */
  const reset = (stream: http2.ServerHttp2Stream, code: number) => {
    stream.close(code);
    stream.resume();
  };
  /**
   * Gives the answer to a call without a valid token its few seconds. Normally
   * the call ends as soon as the answer is written, but a client that takes
   * nothing can keep it from ever being written.
   */
  const limitAnswer = (stream: http2.ServerHttp2Stream) => {
    const timer = setTimeout(() => {
      if (stream.closed) stream.destroy();
      else reset(stream, http2.constants.NGHTTP2_CANCEL);
    }, tokenlessAnswerMs);
    if (stream.destroyed) clearTimeout(timer);
    else stream.once('close', () => clearTimeout(timer));
  };
  const refused = (code: string) => logger.warn('ended an HTTP/2 call that was over a limit', { code });

  /**
   * Ends a session and its connection now. Node, once it has said goodbye, only waits for the client to close its side,
   * and destroying the session then does nothing. The session's own `socket` won't be destroyed, hence the real one.
   */
  const end = (session: http2.ServerHttp2Session, socket: net.Socket) => {
    session.destroy();
    socket.destroy();
  };

  // Node makes the session, and says so, while it handles this same event.
  let connecting: net.Socket;
  server.prependListener('connection', (socket: net.Socket) => (connecting = socket));
  server.on('session', (session) => {
    const socket = connecting;
    const streams = new Set<http2.ServerHttp2Stream>();
    // Until its first header block is whole, a session has only this long.
    sessions.set(session, { socket, streams, timer: setTimeout(() => end(session, socket), headersTimeoutMs) });
    session.once('close', () => {
      clearTimeout(sessions.get(session)?.timer);
      sessions.delete(session);
    });
  });

  // Before the compatibility API's own listener, which the `request` listener below adds.
  server.on('stream', (stream) => {
    // Kept, because Node takes it off the stream before the stream closes.
    const session = stream.session as http2.ServerHttp2Session | undefined;
    const open = session && sessions.get(session);
    if (open) {
      clearTimeout(open.timer);
      open.timer = undefined;
      open.streams.add(stream);
    }
    /** Ends the call if `overdue`, and in any case lets go of one that was reset but that Node never destroyed. */
    const checkAfter = (ms: number, code: string, overdue: () => boolean) =>
      setTimeout(() => {
        if (stream.destroyed) return;
        if (stream.closed) return void stream.destroy();
        if (!overdue()) return;
        if (!stream.headersSent) refused(code);
        reset(stream, http2.constants.NGHTTP2_CANCEL);
      }, ms);
    const timers = [
      checkAfter(requestTimeoutMs, 'request_timeout', () => stream.state.remoteClose !== 1),
      checkAfter(requestTimeoutMs + callGraceMs, 'call_timeout', () => true),
    ];
    stream.once('close', () => {
      timers.forEach(clearTimeout);
      if (!open) return;
      open.streams.delete(stream);
      if (open.streams.size > 0 || !sessions.has(session!)) return;
      clearTimeout(open.timer);
      // Closing says goodbye, and with no call open the connection normally ends at once. But Node waits for a header
      // block that was begun and never finished, and for a client that doesn't close its side; so a second later it is
      // ended regardless.
      open.timer = setTimeout(() => {
        session!.close();
        open.timer = setTimeout(() => end(session!, open.socket), 1000);
      }, idleSessionMs);
    });
  });

  const onRequest = (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => {
    if (headerListSize(req.rawHeaders) > MAX_HEADER_BYTES) {
      refused('headers_too_large');
      reset(res.stream, http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      return;
    }
    // Node keeps the first of two Authorization headers and drops the other. Joined, they are no token.
    const given = req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1]!.toLowerCase() === 'authorization');
    if (given.length > 1) req.headers.authorization = given.join(', ');
    const { stream } = res;
    handleCall(
      () => limitAnswer(stream),
      () => route(req as unknown as Parameters<Route>[0], res as unknown as Parameters<Route>[1]),
    );
  };
  server.on('request', onRequest);
  // As for HTTP/1.1: with listeners for these, Node answers none of them by itself.
  for (const event of ['checkContinue', 'checkExpectation', 'connect']) server.on(event as 'request', onRequest);

  // A session that breaks the protocol, or whose connection fails. Node has already ended it.
  server.on('sessionError', (error) => {
    const code = fixedCode(error);
    if (code !== 'ECONNRESET' && code !== 'EPIPE') logger.warn('an HTTP/2 connection failed', { code });
  });

  return {
    server,
    stop() {
      stopping ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const [session, { streams }] of sessions) {
          for (const stream of streams) if (stream.closed) stream.destroy();
          // Says goodbye, and ends the session once its calls have.
          session.close();
        }
      });
      return stopping;
    },
    cut() {
      for (const [session, { socket }] of sessions) end(session, socket);
    },
  };
}
