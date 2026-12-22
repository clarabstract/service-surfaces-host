// HTTP/2 test clients (cleartext, prior knowledge): Node's own, for calls a
// well-behaved client makes, and one that writes frames by hand, for what
// Node's client refuses to do (keep sending on a stream the server has reset).
import http2 from 'node:http2';
import net from 'node:net';
import type http from 'node:http';

export interface Http2Answer {
  status: number | undefined;
  headers: http2.IncomingHttpHeaders;
  /** The trailers, or null when the answer had none (a gRPC trailers-only answer has its status in `headers`). */
  trailers: http2.IncomingHttpHeaders | null;
  body: Buffer;
  /** The code the stream closed with: 0 is NO_ERROR, 8 is CANCEL. */
  rstCode: number;
  /** Whether a `100 Continue` came first. */
  continued: boolean;
  /** Milliseconds from opening the stream until it closed. */
  ms: number;
}

export interface Http2CallOptions {
  /** Sent, and the request ended. */
  body?: string | Buffer;
  /** Sent over and over for as long as the stream takes it, never ended: a client still uploading. */
  keepSending?: Buffer;
  /** Sent once, and the request left open: a body that stalls. */
  stall?: string | Buffer;
  /** Sent only once a `100 Continue` arrives. */
  bodyOnContinue?: string | Buffer;
  /** Sends `body` only after this many milliseconds: a call still in flight meanwhile. */
  bodyAfterMs?: number;
  waitMs?: number;
}

/** One call on a session of Node's HTTP/2 client. Resolves when its stream closes; rejects if it hasn't after `waitMs` (5 s). */
export function http2Call(session: http2.ClientHttp2Session, method: string, path: string, headers: Record<string, string> = {}, options: Http2CallOptions = {}): Promise<Http2Answer> {
  const { body, keepSending, stall, bodyOnContinue, bodyAfterMs = 0, waitMs = 5000 } = options;
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const hasBody = body !== undefined || keepSending !== undefined || stall !== undefined || bodyOnContinue !== undefined;
    const stream = session.request({ ':method': method, ':path': path, ...headers }, { endStream: !hasBody });
    const chunks: Buffer[] = [];
    const answer: Http2Answer = { status: undefined, headers: {}, trailers: null, body: Buffer.alloc(0), rstCode: -1, continued: false, ms: 0 };
    const timer = setTimeout(() => {
      reject(new Error(`${method} ${path}: the stream was still open after ${waitMs} ms (status ${answer.status})`));
      stream.destroy();
    }, waitMs);
    stream.on('continue', () => {
      answer.continued = true;
      if (bodyOnContinue !== undefined) stream.end(bodyOnContinue);
    });
    stream.on('response', (got) => {
      answer.status = got[':status'];
      answer.headers = got;
    });
    stream.on('trailers', (got) => (answer.trailers = got));
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    // A reset with an error code (CANCEL, say) is an 'error' too; the code is what the tests read.
    stream.on('error', () => {});
    stream.on('close', () => {
      clearTimeout(timer);
      answer.body = Buffer.concat(chunks);
      answer.rstCode = stream.rstCode;
      answer.ms = performance.now() - start;
      resolve(answer);
    });
    if (body !== undefined && bodyAfterMs) setTimeout(() => stream.end(body), bodyAfterMs);
    else if (body !== undefined) stream.end(body);
    else if (stall !== undefined) stream.write(stall);
    else if (keepSending !== undefined) {
      const more = () => {
        while (!stream.closed && !stream.destroyed && stream.write(keepSending));
      };
      stream.on('drain', more);
      more();
    }
  });
}

/** A session of Node's client to a loopback port. Its errors are swallowed: the tests read what each call got. */
export function http2Session(port: number): http2.ClientHttp2Session {
  // Node's client goes on counting the unsent body of a call the server refused: after some 10 MB of them on one
  // session it fails the next call itself (ENHANCE_YOUR_CALM), whatever the server did. The tests refuse more than that.
  const session = http2.connect(`http://127.0.0.1:${port}`, { maxSessionMemory: 200 });
  session.on('error', () => {});
  return session;
}

export const text = (answer: Http2Answer): string => answer.body.toString('utf8');
export const json = (answer: Http2Answer): any => JSON.parse(text(answer));

export interface Metered {
  path: string | undefined;
  /** Bytes of the request's body our code (a surface, and the libraries under it) took from Node. */
  taken: number;
  /** How many of them it had taken when the answer's headers went out; null until they do. */
  takenBeforeAnswer: number | null;
}

/**
 * Counts what the request listener takes of each request's body on an HTTP/2
 * server: every chunk read from a request, however it is read, is emitted as
 * 'data'. Bytes Node holds in its own buffers and never hands over don't count.
 */
export function meterBodies(server: http2.Http2Server): Metered[] {
  const streams: Metered[] = [];
  const meter = (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => {
    const metered: Metered = { path: req.url, taken: 0, takenBeforeAnswer: null };
    streams.push(metered);
    const emit = req.emit.bind(req);
    req.emit = ((event: string, ...args: unknown[]) => {
      if (event === 'data') metered.taken += (args[0] as Buffer).byteLength;
      return emit(event, ...args);
    }) as typeof req.emit;
    const stream = res.stream;
    const respond = stream.respond.bind(stream);
    stream.respond = (...args: Parameters<typeof stream.respond>) => {
      metered.takenBeforeAnswer = metered.taken;
      return respond(...args);
    };
  };
  server.prependListener('request', meter);
  server.prependListener('checkContinue', meter);
  return streams;
}

/**
 * The streams an HTTP/2 server has been given and not yet let go of (their
 * 'close' hasn't come), each as `<id> <path>`. A stream Node never destroys
 * stays here for good.
 */
export function openStreams(server: http2.Http2Server): Map<http2.ServerHttp2Stream, string> {
  const open = new Map<http2.ServerHttp2Stream, string>();
  server.on('stream', (stream, headers) => {
    open.set(stream, `${stream.id} ${headers[':path']}`);
    stream.once('close', () => open.delete(stream));
  });
  return open;
}

// --- Frames by hand. HPACK as literals without Huffman coding, which every decoder accepts.

const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
export const FRAME = { DATA: 0, HEADERS: 1, RST_STREAM: 3, SETTINGS: 4, PING: 6, GOAWAY: 7, WINDOW_UPDATE: 8 } as const;
const CONTINUATION = 9;
const END_STREAM = 0x1;
const ACK = 0x1;
const END_HEADERS = 0x4;

function frame(type: number, flags: number, streamId: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head.writeUInt8(type, 3);
  head.writeUInt8(flags, 4);
  head.writeUInt32BE(streamId, 5);
  return Buffer.concat([head, payload]);
}

function hpackString(value: string): Buffer {
  const bytes = Buffer.from(value);
  if (bytes.length < 127) return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  const prefix = [127];
  let rest = bytes.length - 127;
  while (rest >= 128) {
    prefix.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  prefix.push(rest);
  return Buffer.concat([Buffer.from(prefix), bytes]);
}

export interface RawSession {
  socket: net.Socket;
  /** Frames the server sent, by type, as `[streamId, payload]`. */
  received: Map<number, [number, Buffer][]>;
  /** The error code of each RST_STREAM the server sent, by stream. */
  resets: Map<number, number>;
  /** The error code of the server's GOAWAY, or null. */
  goaway: number | null;
  closed: boolean;
  /** Opens a stream with a HEADERS frame; `end` sets END_STREAM. */
  open(streamId: number, method: string, path: string, headers?: Record<string, string> | [string, string][], end?: boolean): void;
  /** Opens a stream with a CONNECT, which has no path. */
  connect(streamId: number, authority: string): void;
  /** Begins a header block and never finishes it. */
  dangle(streamId: number): void;
  reset(streamId: number): void;
  ping(): void;
  /** Writes `total` bytes of DATA on a stream in 16 KiB frames, as fast as the socket takes them, whatever the server says. Resolves to the bytes written before the connection closed. */
  flood(streamId: number, total: number): Promise<number>;
  /** The body the server sent on a stream so far. */
  body(streamId: number): Buffer;
  close(): void;
}

/** Connects, sends the preface and an empty SETTINGS, acks the server's (unless told not to), and records every frame the server sends. */
export function rawSession(port: number, options: { acknowledge?: boolean; window?: number; keepOpen?: boolean } = {}): Promise<RawSession> {
  return new Promise((resolve, reject) => {
    // With `keepOpen` it doesn't close its side when the server closes the other.
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: options.keepOpen === true });
    // A header block larger than one frame goes on in CONTINUATION frames.
    const send = (streamId: number, fields: [string, string][], end: boolean) => {
      const block = Buffer.concat(fields.map(([name, value]) => Buffer.concat([Buffer.from([0]), hpackString(name), hpackString(value)])));
      for (let at = 0; at < block.length; at += 16 * 1024) {
        const last = at + 16 * 1024 >= block.length ? END_HEADERS : 0;
        socket.write(frame(at === 0 ? FRAME.HEADERS : CONTINUATION, last | (end && at === 0 ? END_STREAM : 0), streamId, block.subarray(at, at + 16 * 1024)));
      }
    };
    const session: RawSession = {
      socket,
      received: new Map(),
      resets: new Map(),
      goaway: null,
      closed: false,
      open(streamId, method, path, headers = {}, end = false) {
        const fields = [[':method', method], [':scheme', 'http'], [':path', path], [':authority', '127.0.0.1'], ...(Array.isArray(headers) ? headers : Object.entries(headers))];
        send(streamId, fields as [string, string][], end);
      },
      connect: (streamId, authority) => send(streamId, [[':method', 'CONNECT'], [':authority', authority]], false),
      dangle: (streamId) => void socket.write(frame(FRAME.HEADERS, 0, streamId)),
      reset(streamId) {
        socket.write(frame(FRAME.RST_STREAM, 0, streamId, Buffer.from([0, 0, 0, 8])));
      },
      ping() {
        if (!socket.destroyed) socket.write(frame(FRAME.PING, 0, 0, Buffer.alloc(8)));
      },
      async flood(streamId, total) {
        const data = frame(FRAME.DATA, 0, streamId, Buffer.alloc(16 * 1024, 'a'));
        let written = 0;
        while (written < total && !socket.destroyed) {
          written += 16 * 1024;
          if (!socket.write(data)) await new Promise<void>((done) => {
            const go = () => {
              socket.off('drain', go);
              socket.off('close', go);
              done();
            };
            socket.once('drain', go);
            socket.once('close', go);
          });
        }
        return written;
      },
      body: (streamId) => Buffer.concat((session.received.get(FRAME.DATA) ?? []).filter(([id]) => id === streamId).map(([, payload]) => payload)),
      close: () => socket.destroy(),
    };
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 9) {
        const length = buffered.readUIntBE(0, 3);
        if (buffered.length < 9 + length) break;
        const type = buffered.readUInt8(3);
        const flags = buffered.readUInt8(4);
        const streamId = buffered.readUInt32BE(5) & 0x7fffffff;
        const payload = buffered.subarray(9, 9 + length);
        buffered = buffered.subarray(9 + length);
        if (!session.received.has(type)) session.received.set(type, []);
        session.received.get(type)!.push([streamId, payload]);
        if (type === FRAME.SETTINGS && !(flags & ACK) && options.acknowledge !== false) socket.write(frame(FRAME.SETTINGS, ACK, 0));
        if (type === FRAME.RST_STREAM) session.resets.set(streamId, payload.readUInt32BE(0));
        if (type === FRAME.GOAWAY) session.goaway = payload.readUInt32BE(4);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => (session.closed = true));
    socket.once('error', reject);
    socket.once('connect', () => {
      // `window` is how much of each answer's body the server may send: SETTINGS_INITIAL_WINDOW_SIZE.
      const settings = Buffer.alloc(options.window === undefined ? 0 : 6);
      if (options.window !== undefined) {
        settings.writeUInt16BE(4, 0);
        settings.writeUInt32BE(options.window, 2);
      }
      socket.write(Buffer.concat([PREFACE, frame(FRAME.SETTINGS, 0, 0, settings)]));
      resolve(session);
    });
  });
}

/** Resolves once `check` holds, or after `ms`; gives what `check` last said. */
export async function until(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
}

/** Whether anything accepts connections on a loopback port. */
export function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** The port a listening server took. */
export const portOf = (server: http.Server | http2.Http2Server): number => (server.address() as net.AddressInfo).port;
