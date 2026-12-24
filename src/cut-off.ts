import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, type Http2ServerResponse, type ServerHttp2Stream } from 'node:http2';

// Ending an answer whose client doesn't take it.

/** Resets a call, and lets go of what Node holds of its body: Node keeps a stream whose paused request has some left. */
export function resetCall(stream: ServerHttp2Stream, code: number): void {
  stream.close(code);
  stream.resume();
}

/** Resets a call that is still open after `ms`. */
export function cutOffCall(stream: ServerHttp2Stream, ms: number): void {
  const timer = setTimeout(() => {
    if (stream.closed) stream.destroy();
    else resetCall(stream, constants.NGHTTP2_CANCEL);
  }, ms);
  if (stream.destroyed) clearTimeout(timer);
  else stream.once('close', () => clearTimeout(timer));
}

/** Cuts an answer off that isn't fully taken after `ms`: over HTTP/2 its call is reset, and over HTTP/1.1 its connection closes. */
export function cutOffAnswer(req: IncomingMessage, res: ServerResponse, ms: number): void {
  if (req.httpVersionMajor === 2) return cutOffCall((res as unknown as Http2ServerResponse).stream, ms);
  const { socket } = req;
  const timer = setTimeout(() => socket.destroy(), ms);
  if (res.destroyed) clearTimeout(timer);
  // It comes once the whole answer has been handed over, or the connection has closed.
  else res.once('close', () => clearTimeout(timer));
}
