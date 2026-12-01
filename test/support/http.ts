import net from 'node:net';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Listening {
  port: number;
  url: string;
  sockets: net.Socket[];
  close(): Promise<void>;
}

export async function listen(server: http.Server): Promise<Listening> {
  const sockets: net.Socket[] = [];
  server.on('connection', (socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    sockets,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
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
