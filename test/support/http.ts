import net from 'node:net';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Connection {
  socket: net.Socket;
  openedAt: number;
  /** performance.now() when the server's side closed, if it has. */
  closedAt?: number;
  /** How many requests Node's parser framed on this connection and handed to the server. */
  requests: number;
}

export interface Listening {
  port: number;
  url: string;
  sockets: net.Socket[];
  /** Every connection the server accepted, with when it opened and closed. */
  connections: Connection[];
  /** The server's side of the connection accepted after `before` others, once it has closed (or after `ms`). */
  closed(before: number, ms?: number): Promise<Connection>;
  close(): Promise<void>;
}

/** Starts a server on a loopback port and watches it. */
export async function listen(server: http.Server): Promise<Listening> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return observe(server);
}

/** Watches the connections of a server that is already listening. */
export function observe(server: http.Server): Listening {
  const sockets: net.Socket[] = [];
  const connections: Connection[] = [];
  const bySocket = new WeakMap<net.Socket, Connection>();
  server.on('connection', (socket) => {
    sockets.push(socket);
    const connection: Connection = { socket, openedAt: performance.now(), requests: 0 };
    connections.push(connection);
    bySocket.set(socket, connection);
    socket.once('close', () => (connection.closedAt = performance.now()));
  });
  const count = (req: http.IncomingMessage) => {
    const connection = bySocket.get(req.socket as net.Socket);
    if (connection) connection.requests++;
  };
  // Every request Node hands the server comes through one of these. (A
  // checkContinue listener of its own would stop Node answering 100 itself,
  // so only a server that already listens gets one.)
  server.prependListener('request', count);
  if (server.listenerCount('checkContinue') > 0) server.prependListener('checkContinue', count);
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    sockets,
    connections,
    async closed(before, ms = 500) {
      const connection = connections[before]!;
      if (connection.closedAt === undefined && !connection.socket.destroyed) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, ms);
          connection.socket.once('close', () => {
            clearTimeout(timer);
            resolve(undefined);
          });
        });
      }
      await new Promise((resolve) => setImmediate(resolve));
      return connection;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface Exchange {
  /** Everything the server sent, as latin1 text. */
  raw: string;
  /** The status line of each response, in order, interim ones included. */
  statuses: number[];
  /** Milliseconds from connecting until the connection closed, or null if it was still open at the end. */
  closedMs: number | null;
}

/**
 * A raw client. By default it keeps its side open after the server's FIN
 * (`allowHalfOpen`), as a client still sending its body would; with
 * `halfOpen: false` it closes its side as soon as the server does. Writes
 * each part in turn (a number is a pause in milliseconds); with `stream`,
 * keeps writing `stream.chunk` every `stream.everyMs` while it can.
 * `onContinue` is written when a `100 Continue` arrives. Resolves when the
 * connection closes or `waitMs` passes.
 */
export function exchange(
  port: number,
  parts: (string | Buffer | number)[],
  options: { waitMs?: number; halfOpen?: boolean; stream?: { chunk: Buffer; everyMs: number }; onContinue?: string | Buffer } = {},
): Promise<Exchange> {
  const { waitMs = 3000, halfOpen = true, stream, onContinue } = options;
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const start = performance.now();
    let raw = '';
    let closedMs: number | null = null;
    let continued = false;
    let interval: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(timer);
      clearInterval(interval);
      socket.destroy();
      resolve({ raw, statuses: [...raw.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1])), closedMs });
    };
    const timer = setTimeout(finish, waitMs);
    socket.on('data', (data) => {
      raw += data.toString('latin1');
      if (onContinue !== undefined && !continued && raw.startsWith('HTTP/1.1 100 ')) {
        continued = true;
        socket.write(onContinue, () => {});
      }
    });
    socket.on('end', () => {
      if (!halfOpen) socket.end();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      closedMs = performance.now() - start;
      finish();
    });
    socket.on('connect', async () => {
      for (const part of parts) {
        if (socket.destroyed) return;
        if (typeof part === 'number') await new Promise((r) => setTimeout(r, part));
        else socket.write(part, () => {});
      }
      if (stream) {
        interval = setInterval(() => {
          if (socket.destroyed || !socket.writable) return clearInterval(interval);
          socket.write(stream.chunk, () => {});
        }, stream.everyMs);
      }
    });
  });
}

export interface JsonResponse {
  status: number;
  headers: Headers;
  body: any;
}

/** POSTs a JSON body to /graphql and returns the status, headers and parsed body. */
export async function post(url: string, token: string | undefined, body: unknown, extraHeaders: Record<string, string> = {}): Promise<JsonResponse> {
  const response = await fetch(`${url}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/graphql-response+json, application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, body: parsed };
}

/** The body that runs a registered document by its ID. */
export function byId(id: string, variables?: Record<string, unknown>): Record<string, unknown> {
  return { extensions: { persistedQuery: { version: 1, sha256Hash: id } }, ...(variables ? { variables } : {}) };
}

export interface RawResult {
  /** Milliseconds from sending the headers to the first response byte, or null if none came. */
  firstByteMs: number | null;
  /** Milliseconds from sending the headers until the server closed the connection, or null. */
  closedMs: number | null;
  /** The status of the first response, interim ones (100) included. */
  status: number | null;
  /** Everything the server sent, as latin1 text. */
  raw: string;
  head: string;
  text: string;
}

/**
 * Sends `head` (request line and headers) over a raw socket, then `body`
 * after `bodyDelayMs` if the connection is still open (or as soon as a
 * `100 Continue` arrives, with `bodyOnContinue`). Resolves when the server
 * closes the connection or `waitMs` passes.
 */
export function rawRequest(
  port: number,
  head: string,
  options: { body?: Buffer | string; bodyDelayMs?: number; bodyOnContinue?: boolean; waitMs?: number } = {},
): Promise<RawResult> {
  const { body, bodyDelayMs = 0, bodyOnContinue = false, waitMs = 3000 } = options;
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const start = performance.now();
    let firstByteMs: number | null = null;
    let closedMs: number | null = null;
    let data = '';
    let sent = false;
    let timer: NodeJS.Timeout;
    const sendBody = () => {
      if (sent || body === undefined || socket.destroyed || closedMs !== null) return;
      sent = true;
      socket.write(body, () => {});
    };
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const [headPart = '', ...rest] = data.split('\r\n\r\n');
      const status = /^HTTP\/1\.1 (\d{3})/.exec(headPart)?.[1];
      resolve({ firstByteMs, closedMs, status: status ? Number(status) : null, raw: data, head: headPart, text: rest.join('\r\n\r\n') });
    };
    socket.on('connect', () => {
      socket.write(head);
      if (body !== undefined && !bodyOnContinue) setTimeout(sendBody, bodyDelayMs);
      if (body !== undefined && bodyOnContinue) setTimeout(sendBody, waitMs * 0.8);
    });
    socket.on('data', (chunk) => {
      if (firstByteMs === null) firstByteMs = performance.now() - start;
      data += chunk.toString('latin1');
      if (bodyOnContinue && data.startsWith('HTTP/1.1 100 ')) sendBody();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      closedMs = performance.now() - start;
      finish();
    });
    socket.on('end', () => {
      if (closedMs === null) closedMs = performance.now() - start;
    });
    timer = setTimeout(finish, waitMs);
  });
}

/** Request line and headers, a POST to /graphql unless told otherwise. */
export function requestHead(headers: Record<string, string>, method = 'POST', target = '/graphql'): string {
  const lines = [`${method} ${target} HTTP/1.1`, 'Host: 127.0.0.1', 'Content-Type: application/json', 'Accept: application/json'];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** One chunk of a chunked body, plus the final empty chunk when `last`. */
export function chunk(payload: Buffer | string, last = true): Buffer {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from(last ? '\r\n0\r\n\r\n' : '\r\n')]);
}
