import http2 from 'node:http2';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorDetails, type Logger } from 'graphql-command-runner';
import { requestPath } from 'node-http-refusal';

/**
 * The Node HTTP/2 server's options. Node leaves the first two open. The rest
 * are Node 26's defaults, and stating them is the point: a later Node can't
 * then change a limit this service relies on without anyone noticing.
 */
export const HTTP2_SERVER_OPTIONS = {
  settings: {
    // Node's default is unlimited: one connection could hold tens of thousands of
    // streams open until maxSessionMemory stopped it. Past 100, a stream is refused (retry-safe), the session kept.
    maxConcurrentStreams: 100,
    // Node's default is 64 KiB. 16 KiB of headers, as on HTTP/1.1 (maxHeaderSize).
    maxHeaderListSize: 16 * 1024,
  },
  // Megabytes one session may hold (streams, headers, queued frames) before Node refuses it more.
  maxSessionMemory: 10,
  maxHeaderListPairs: 128,
  // Invalid frames, and streams refused for the stream limit, that one session may send before Node closes it.
  maxSessionInvalidFrames: 1000,
  maxSessionRejectedStreams: 100,
  // Resets a client may send: a burst of 1000, then 33 a second (rapid reset).
  streamResetBurst: 1000,
  streamResetRate: 33,
} as const satisfies http2.ServerOptions;

/**
 * A session nothing has happened on for this long is closed. Node's default
 * is never. Every frame either way counts, so a call still being answered
 * keeps its session.
 */
export const HTTP2_IDLE_SESSION_TIMEOUT_MS = 30_000;

export interface Http2Listener {
  readonly server: http2.Http2Server;
  /** Stops taking sessions and streams; calls in flight finish first. Every call gets the one promise. */
  close(): Promise<void>;
}

/**
 * An HTTP/2 server for `route`, not yet listening: cleartext, by prior
 * knowledge only. `http2.createServer` speaks nothing else: no TLS, no
 * HTTP/1.1, no Upgrade. Requests reach `route` as they do over HTTP/1.1,
 * through Node's compatibility API.
 *
 * HTTP/2 has no `requestTimeout`, `headersTimeout` or `keepAliveTimeout`.
 * Two timeouts stand in for them: a session idle for `idleSessionTimeoutMs`
 * is closed, and a stream still open `requestTimeoutMs` after it was opened
 * is reset, whatever it was waiting for. The same timer lets go of a stream
 * that was reset long before but that Node never destroyed.
 */
export function createHttp2Listener(
  route: (req: IncomingMessage, res: ServerResponse) => void,
  options: { requestTimeoutMs: number; idleSessionTimeoutMs: number; logger: Logger },
): Http2Listener {
  const { requestTimeoutMs, idleSessionTimeoutMs, logger } = options;
  const server = http2.createServer(HTTP2_SERVER_OPTIONS);
  const listener = route as unknown as (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => void;
  server.on('request', listener);
  // As for HTTP/1.1: with a listener here Node sends no `100 Continue` by itself.
  server.on('checkContinue', listener);

  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    // Graceful: GOAWAY, and streams in flight (each bounded below) finish.
    session.setTimeout(idleSessionTimeoutMs, () => session.close());
  });
  server.on('stream', (stream, headers) => {
    const timer = setTimeout(() => {
      if (stream.destroyed) return;
      // Already answered and reset, but still here: Node keeps a stream whose request was left paused with part of
      // its body unread and a reader attached (Yoga and connect-node both leave one so, past the body limit).
      if (stream.closed) return void stream.destroy();
      // Logged only for a call not yet answered. A caller without a token is answered at once, so it can't bring a
      // line about; it can still hold its refused stream open to here, by never reading the refusal.
      if (!stream.headersSent) {
        logger.warn('ended an HTTP/2 call that was still open after the request timeout', { method: headers[':method'], path: requestPath(headers[':path']) });
      }
      stream.close(http2.constants.NGHTTP2_CANCEL);
    }, requestTimeoutMs);
    stream.once('close', () => clearTimeout(timer));
  });
  // A session that breaks the protocol, or whose connection fails. Node has already ended it.
  server.on('sessionError', (error: Error & { code?: string }) => {
    if (error.code !== 'ECONNRESET') logger.warn('an HTTP/2 session failed', { error: errorDetails(error) });
  });

  let closing: Promise<void> | undefined;
  return {
    server,
    close() {
      closing ??= new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        for (const session of sessions) session.close();
      });
      return closing;
    },
  };
}
