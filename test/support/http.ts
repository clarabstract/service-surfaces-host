import net from 'node:net';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeId, newId, type Caller } from 'graphql-command-runner';

export async function listen(server: http.Server): Promise<{ port: number; url: string; sockets: net.Socket[]; close(): Promise<void> }> {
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

/** POSTs a GraphQL request and returns the status, headers and parsed body. */
export async function graphql(
  url: string,
  token: string | undefined,
  query: string,
  variables?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await fetch(`${url}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/graphql-response+json, application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, body };
}

export interface RawResult {
  /** Milliseconds from sending the headers to the first response byte, or null if none came. */
  firstByteMs: number | null;
  /** Milliseconds from sending the headers until the server closed the connection, or null. */
  closedMs: number | null;
  status: number | null;
  head: string;
  text: string;
}

/**
 * Sends `head` (request line and headers) over a raw socket, then `body`
 * after `bodyDelayMs` if the connection is still open. Resolves when the
 * server closes the connection or `waitMs` passes.
 */
export function rawRequest(port: number, head: string, options: { body?: Buffer | string; bodyDelayMs?: number; waitMs?: number } = {}): Promise<RawResult> {
  const { body, bodyDelayMs = 0, waitMs = 3000 } = options;
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const start = performance.now();
    let firstByteMs: number | null = null;
    let closedMs: number | null = null;
    let data = '';
    let timer: NodeJS.Timeout;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const [headPart = '', ...rest] = data.split('\r\n\r\n');
      const status = /^HTTP\/1\.1 (\d{3})/.exec(headPart)?.[1];
      resolve({ firstByteMs, closedMs, status: status ? Number(status) : null, head: headPart, text: rest.join('\r\n\r\n') });
    };
    socket.on('connect', () => {
      socket.write(head);
      if (body !== undefined) {
        setTimeout(() => {
          if (!socket.destroyed && closedMs === null) socket.write(body, () => {});
        }, bodyDelayMs);
      }
    });
    socket.on('data', (chunk) => {
      if (firstByteMs === null) firstByteMs = performance.now() - start;
      data += chunk.toString('latin1');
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

/** Request line and headers for a POST to /graphql. */
export function postHead(headers: Record<string, string>): string {
  const lines = ['POST /graphql HTTP/1.1', 'Host: 127.0.0.1', 'Content-Type: application/json', 'Accept: application/json'];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** Callers by token, as a stand-in for jwt-tenant-auth. */
export function testCallers(serviceName: string) {
  const read = `${serviceName}:read`;
  const write = `${serviceName}:write`;
  const householdA = encodeId(newId())!;
  const householdB = encodeId(newId())!;
  const callers: Record<string, Caller> = {
    'chat-a': { userId: encodeId(newId())!, tenantId: householdA, roles: ['CHAT'], scopes: [read, write] },
    'chat-b': { userId: encodeId(newId())!, tenantId: householdB, roles: ['CHAT'], scopes: [read, write] },
    'script-a': { userId: encodeId(newId())!, tenantId: householdA, roles: ['SCRIPT'], scopes: [read, write] },
    'chat-a-read-only': { userId: encodeId(newId())!, tenantId: householdA, roles: ['CHAT'], scopes: [read] },
    'chat-a-other-service': { userId: encodeId(newId())!, tenantId: householdA, roles: ['CHAT'], scopes: ['other-service:write'] },
  };
  const seen: Headers[] = [];
  const authenticate = (headers: Headers): Caller | undefined => {
    seen.push(headers);
    const header = headers.get('authorization') ?? '';
    const match = /^Bearer (\S+)$/.exec(header);
    if (match?.[1] === 'throws') throw new Error('key fetch failed');
    return match ? callers[match[1]!] : undefined;
  };
  return { callers, authenticate, seen, householdA, householdB };
}
