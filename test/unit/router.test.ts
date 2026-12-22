// The router on its own, behind a real Node server, with stand-in surfaces
// and a stand-in token check: which request targets reach which surface,
// what a request no surface serves gets with and without a valid token, and
// what a failing surface sends back.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { MAX_WAITING_REQUESTS } from 'node-http-refusal';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import { createRouter, type Mount } from '../../src/router.ts';
import { loginDiscovery } from '../../src/login-discovery.ts';
import { exchange, listen, rawRequest, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const DISCOVERY = '/.well-known/oauth-protected-resource/mcp';
const MiB = 1024 * 1024;
/** The longest a refused connection may stay open, from when it opened: scheduling slack only. */
const CLOSE_MS = 300;
/** How long the token check takes for `Bearer slow`. */
const SLOW_CHECK_MS = 1500;

/** A surface that records each target it is handed and answers 200, mounted at a path, or by prefix. */
function recordingMount(path: string, seen: string[], prefix = false): Mount {
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    seen.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' }).end('mounted');
  };
  return prefix ? { surface: 'connect', pathPrefix: path, handle } : { surface: 'graphql', path, handle };
}

/** `valid` is a caller; `no-tenant` is refused as not allowed; `throws` is a fault of the token check. */
function standInAuthenticate() {
  const seen: (string | null)[] = [];
  const authenticate = async (headers: RequestHeaders): Promise<AuthenticateResult> => {
    const authorization = headers.get('authorization');
    seen.push(authorization);
    if (authorization === 'Bearer valid') return { ok: true, caller: { userId: 'u', tenantId: 't', roles: [], scopes: [] }, tenants: ['t'] };
    if (authorization === 'Bearer no-tenant') return { ok: false, outcome: 'notAllowed', message: 'The token lists no tenant.' };
    if (authorization === 'Bearer no-choice') return { ok: false, outcome: 'tenantNotNamed', message: 'Name one with the Tenant-Id header.', tenants: ['t1', 't2'] };
    if (authorization === 'Bearer wordy') return { ok: false, outcome: 'unauthenticated', message: 'x'.repeat(2000) };
    if (authorization === 'Bearer throws') throw new Error('issuer keys unavailable: https://issuer.example/jwks.json');
    if (authorization === 'Bearer keys-unavailable') {
      // Shaped like jwt-tenant-auth's IssuerKeysUnavailableError, which is told by its name.
      const error = new Error('The key a token names is not among the keys fetched from https://issuer.example/jwks.json less than 30 s ago', { cause: new Error('no applicable key') });
      error.name = 'IssuerKeysUnavailableError';
      throw error;
    }
    if (authorization === 'Bearer slow') {
      await new Promise((resolve) => setTimeout(resolve, SLOW_CHECK_MS));
      return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
    }
    return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
  };
  return { authenticate, seen };
}

/** A server that routes both `request` and `checkContinue`, as the host's does. */
function serverFor(route: ReturnType<typeof createRouter>): http.Server {
  const server = http.createServer(route);
  server.on('checkContinue', route);
  return server;
}

describe("the router's table of mounts", () => {
  const route = (mounts: Mount[]) => () =>
    createRouter({
      mounts,
      discovery: loginDiscovery({ publicOrigin: 'https://x.example', trustedIssuers: [], scopes: { read: 's:read', write: 's:write' } }),
      tokenCheck: standInAuthenticate(),
      logger: memoryLogger(),
    });
  const mount = (path: string, prefix = false): Mount => recordingMount(path, [], prefix);

  it('refuses mounts that would claim the same path, a prefix not ending in /, and one over the discovery document', () => {
    assert.throws(route([mount('/graphql'), mount('/graphql')]), /\/graphql and \/graphql overlap/);
    assert.throws(route([mount('/api/', true), mount('/api/items')]), /overlap/);
    assert.throws(route([mount('/api/', true), mount('/api/x/', true)]), /overlap/);
    assert.throws(route([mount('/api', true)]), /must end with \//);
    assert.throws(route([mount('/.well-known/', true)]), /login discovery/);
    assert.doesNotThrow(route([mount('/graphql'), mount('/api/', true), mount('/mcp'), mount('/jsonrpc'), mount('/media_wishlist.v1.MediaWishlistService/', true)]));
  });
});

describe('the router', () => {
  let http_: Listening;
  const seen: string[] = [];
  const logger = memoryLogger();
  const auth = standInAuthenticate();
  const discovery = loginDiscovery({ publicOrigin: 'https://wishlist.example.test', trustedIssuers: ['https://issuer.example/'], scopes: { read: 'media-wishlist:read', write: 'media-wishlist:write' } });

  before(async () => {
    const throwsSync: Mount = {
      surface: 'rest',
      path: '/throws',
      handle() {
        throw new Error('secret detail: SELECT * FROM item WHERE tenant_id = 42');
      },
    };
    const rejects: Mount = {
      surface: 'jsonrpc',
      path: '/rejects',
      async handle() {
        throw new Error('secret detail: duplicate key value violates unique constraint "item_title_key"');
      },
    };
    const rejectsAfterHeaders: Mount = {
      surface: 'mcp',
      path: '/rejects-late',
      async handle(_req, res) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        throw new Error('secret detail after headers');
      },
    };
    const prefixed = recordingMount('/svc.v1.Svc/', seen, true);
    const route = createRouter({ mounts: [recordingMount('/graphql', seen), prefixed, throwsSync, rejects, rejectsAfterHeaders], discovery, tokenCheck: auth, logger });
    http_ = await listen(serverFor(route));
  });
  after(async () => {
    await http_.close();
  });

  const get = async (target: string, method = 'GET', options: { close?: boolean; token?: string } = {}) => {
    const { close = true, token } = options;
    const before = seen.length;
    const head = `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${token ? `Authorization: Bearer ${token}\r\n` : ''}${close ? 'Connection: close\r\n' : ''}\r\n`;
    const result = await rawRequest(http_.port, head, { waitMs: 1500 });
    return { ...result, reached: seen.length > before ? seen.at(-1) : undefined };
  };

  it('sends the exact path to its surface, with or without a query string, and leaves the token to it', async () => {
    const checks = auth.seen.length;
    for (const target of ['/graphql', '/graphql?x=1', '/graphql?', '/graphql?x=/health', '/graphql?a=/graphql/../x']) {
      const result = await get(target);
      assert.equal(result.status, 200, target);
      assert.equal(result.reached, target, target);
    }
    assert.equal(auth.seen.length, checks, 'the router checked no token for a mounted path');
  });

  it('sends every path under a prefix to its surface, and leaves the token to it', async () => {
    const checks = auth.seen.length;
    for (const target of ['/svc.v1.Svc/', '/svc.v1.Svc/Method', '/svc.v1.Svc/NoSuchMethod?x=1', '/svc.v1.Svc/a/b', '/svc.v1.Svc//x']) {
      const result = await get(target, 'POST');
      assert.equal(result.status, 200, target);
      assert.equal(result.reached, target, target);
    }
    assert.equal(auth.seen.length, checks, 'the router checked no token for a mounted prefix');
  });

  const unserved = [
    '/',
    '/svc.v1.Svc',
    '/SVC.v1.Svc/Method',
    '/x/svc.v1.Svc/Method',
    '/svc.v1.Svc%2FMethod',
    '/%73vc.v1.Svc/Method',
    '/graphql/',
    '/graphql/x',
    '/graphqlx',
    '/GRAPHQL',
    '/Graphql',
    '/%67raphql',
    '/%2Fgraphql',
    '/graphql%2F',
    '/graphql%3F',
    '/graphql%00',
    '//graphql',
    '///graphql',
    '/./graphql',
    '/x/../graphql',
    '/graphql/.',
    '/graphql;a=b',
    '/x?/graphql',
    'http://127.0.0.1/graphql',
    'HTTP://127.0.0.1/graphql',
    '/mcp',
    '/health',
    '/__proto__',
    '/constructor',
    '/hasOwnProperty',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/',
    '/.well-known/oauth-protected-resource/mcp/',
    '/.well-known/oauth-protected-resource/MCP',
    '/.well-known/oauth-protected-resource/%6Dcp',
    '/.well-known//oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
  ];

  it('refuses every target no surface serves as unauthenticated without a token, all with the same answer', async () => {
    const answers = new Set<string>();
    for (const target of unserved) {
      for (const method of ['GET', 'POST', 'OPTIONS', 'DELETE']) {
        const result = await get(target, method, { close: false });
        assert.equal(result.reached, undefined, `${method} ${target} reached a surface`);
        assert.equal(result.status, 401, `${method} ${target}`);
        answers.add(`${result.head.replace(/\r\ndate: [^\r]*/i, '')}\r\n\r\n${result.text}`);
      }
    }
    assert.equal(answers.size, 1, [...answers].join('\n---\n'));
    const [answer] = answers;
    assert.match(answer!, /\r\nwww-authenticate: Bearer\r\n/i);
    assert.match(answer!, /\r\nconnection: close\r\n/i);
    assert.match(answer!, /\r\n\r\n\{"message":"A valid bearer token is required\."\}$/);
  });

  it('answers 404, and never calls a surface, for every target no surface serves when the token is valid', async () => {
    for (const target of unserved) {
      const result = await get(target, 'GET', { close: false, token: 'valid' });
      assert.equal(result.reached, undefined, `${target} reached a surface`);
      assert.equal(result.status, 404, target);
      assert.equal(result.text, '');
      assert.match(result.head, /\r\nconnection: close/i, target);
    }
  });

  it('refuses the asterisk form and anything unknown the same way: 401 without a token, 404 with one', async () => {
    assert.equal((await get('*', 'OPTIONS')).status, 401);
    assert.equal((await get('/nothing', 'POST')).status, 401);
    assert.equal((await get('*', 'OPTIONS', { token: 'valid' })).status, 404);
    assert.equal((await get('/nothing', 'POST', { token: 'valid' })).status, 404);
  });

  it('passes on the token check’s other refusals, and masks its failures', async () => {
    const notAllowed = await get('/nothing', 'GET', { token: 'no-tenant' });
    assert.equal(notAllowed.status, 403);
    assert.deepEqual(JSON.parse(notAllowed.text), { message: 'The token lists no tenant.' });
    const unnamed = await get('/nothing', 'GET', { token: 'no-choice' });
    assert.equal(unnamed.status, 400);
    assert.deepEqual(JSON.parse(unnamed.text), { message: 'Name one with the Tenant-Id header.' }, 'and the tenants are not listed');
    const wordy = await get('/nothing', 'GET', { token: 'wordy' });
    assert.equal(wordy.status, 401);
    assert.deepEqual(JSON.parse(wordy.text), { message: 'A valid bearer token is required.' }, 'a body over 1 KiB is replaced');
    const failed = await get('/nothing', 'GET', { token: 'throws' });
    assert.equal(failed.status, 500);
    assert.deepEqual(JSON.parse(failed.text), { message: 'Unexpected error.' });
    assert.doesNotMatch(failed.raw, /issuer|jwks/);
    assert.ok(logger.entries.some((e) => JSON.stringify(e.details).includes('issuer keys unavailable')));
  });

  it("never reaches a surface with a target Node's parser refuses", async () => {
    for (const target of ['/graphql#frag', '/gra phql', '/graphql\x01']) {
      const result = await get(target);
      assert.equal(result.reached, undefined, JSON.stringify(target));
      assert.ok(result.status === 400 || result.status === 401, `${JSON.stringify(target)}: ${result.status}`);
    }
  });

  it('serves the login discovery document without a token, with or without a query string, and HEAD', async () => {
    for (const target of [DISCOVERY, `${DISCOVERY}?x=1`]) {
      const result = await get(target);
      assert.equal(result.status, 200, target);
      assert.match(result.head, /content-type: application\/json/i);
      assert.deepEqual(JSON.parse(result.text), JSON.parse(discovery.body));
    }
    const head = await get(DISCOVERY, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  });

  it('serves nothing else at the discovery path: other methods are 401 without a token, 404 with one', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      assert.equal((await get(DISCOVERY, method)).status, 401, method);
      const result = await get(DISCOVERY, method, { token: 'valid' });
      assert.equal(result.status, 404, method);
      assert.equal(result.text, '');
      assert.match(result.head, /connection: close/i);
    }
  });

  it('never reads a body sent with the discovery document request: it closes instead', async () => {
    const head = `GET ${DISCOVERY} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000\r\n\r\n`;
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(1_000_000, 'a'), bodyDelayMs: 1000, waitMs: 2500 });
    assert.equal(result.status, 200);
    assert.match(result.head, /connection: close/i);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('gets its 401 to a token-less client that sends a small body at once, and closes at once on one that keeps sending', async () => {
    const small = `POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2000\r\n\r\n`;
    const statuses: string[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await exchange(http_.port, [small + 'a'.repeat(2000)], { halfOpen: false })).statuses.join(','));
    assert.deepEqual(statuses, Array(30).fill('401'));
    const head = `POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${64 * MiB}\r\n\r\n`;
    const start = http_.connections.length;
    const result = await exchange(http_.port, [head], { waitMs: 2000, stream: { chunk: Buffer.alloc(64 * 1024, 'a'), everyMs: 1 } });
    // A client still sending may see a reset instead of the answer.
    assert.ok(result.statuses.every((s) => s === 401), result.statuses.join(','));
    const side = await http_.closed(start);
    assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= CLOSE_MS, 'closed at once');
    assert.ok(side.socket.bytesRead - Buffer.byteLength(head) <= 2 * 64 * 1024, `read ${side.socket.bytesRead - Buffer.byteLength(head)} body bytes`);
  });
  it('never hands a surface a request pipelined behind a refusal', async () => {
    const before = seen.length;
    const refused = 'POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}';
    const behind = 'POST /graphql HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}';
    const result = await exchange(http_.port, [refused + behind], { halfOpen: false, waitMs: 2000 });
    assert.deepEqual(result.statuses, [401]);
    assert.equal(seen.length, before, 'the surface never saw the second request');
    const later = await exchange(http_.port, [refused, 100, behind], { waitMs: 2500 });
    assert.deepEqual(later.statuses, [401]);
    assert.equal(seen.length, before, 'nor one that arrived after the refusal');
  });

  it('parses none of the requests a token-less client pipelines after its refusal, and closes at once', async () => {
    const refused = 'POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n';
    const pipelined = Buffer.from('GET /nothing HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(2000));
    const start = http_.connections.length;
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const result = await exchange(http_.port, [refused, 100], { waitMs: 2500, stream: { chunk: pipelined, everyMs: 1 } });
    const side = await http_.closed(start, 2000);
    histogram.disable();
    assert.deepEqual(result.statuses, [401]);
    assert.equal(side.requests, 1, `the server framed ${side.requests - 1} requests after the refusal`);
    assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= CLOSE_MS, 'closed at once');
    assert.ok(side.socket.bytesRead - refused.length <= 64 * 1024, `read ${side.socket.bytesRead - refused.length} bytes after the refusal`);
    assert.ok(histogram.max / 1e6 < 200, `the event loop stalled for ${Math.round(histogram.max / 1e6)} ms`);
  });

  it(`drops a connection at once when more than ${MAX_WAITING_REQUESTS} requests wait behind a token check still running`, async () => {
    const first = 'POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer slow\r\nContent-Length: 0\r\n\r\n';
    const behind = 'GET /graphql HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    const before = seen.length;
    const start = http_.connections.length;
    const result = await exchange(http_.port, [first + behind.repeat(MAX_WAITING_REQUESTS + 1)], { halfOpen: false, waitMs: SLOW_CHECK_MS + 1000 });
    assert.deepEqual(result.statuses, []);
    const side = await http_.closed(start);
    assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt < SLOW_CHECK_MS / 2, 'dropped at once');
    assert.equal(seen.length, before, 'no surface saw any of them');
    await new Promise((resolve) => setTimeout(resolve, SLOW_CHECK_MS));
  });

  it('logs a token whose issuer keys are unavailable once, at warn without a stack, and answers each a masked 500', async () => {
    const before = logger.entries.length;
    for (let i = 0; i < 5; i++) {
      const result = await get('/nothing', 'GET', { token: 'keys-unavailable' });
      assert.equal(result.status, 500);
      assert.deepEqual(JSON.parse(result.text), { message: 'Unexpected error.' });
    }
    const lines = logger.entries.slice(before);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]!.level, 'warn');
    assert.doesNotMatch(JSON.stringify(lines[0]!.details), /stack|\bat \S+ \(/);
  });

  it('still answers pipelined requests in order when none is refused', async () => {
    const one = 'GET /graphql?n=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    const two = `GET ${DISCOVERY} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
    const three = 'GET /graphql?n=3 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n';
    const result = await exchange(http_.port, [one + two + three], { halfOpen: false });
    assert.deepEqual(result.statuses, [200, 200, 200]);
    assert.deepEqual(seen.slice(-2), ['/graphql?n=1', '/graphql?n=3']);
  });

  it('sends no 100 Continue for a request no surface serves', async () => {
    for (const token of [undefined, 'valid']) {
      const head = `POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\n${token ? `Authorization: Bearer ${token}\r\n` : ''}Content-Length: 500000\r\nExpect: 100-continue\r\n\r\n`;
      const before = http_.connections.length;
      const result = await exchange(http_.port, [head], { halfOpen: false, waitMs: 1500, onContinue: Buffer.alloc(500_000, 'a') });
      assert.deepEqual(result.statuses, [token ? 404 : 401]);
      assert.equal((await http_.closed(before)).socket.bytesRead, Buffer.byteLength(head));
    }
  });

  it('answers a generic 500 when a surface throws, and logs the cause', async () => {
    for (const target of ['/throws', '/rejects']) {
      const result = await get(target);
      assert.equal(result.status, 500, target);
      assert.match(result.head, /connection: close/i);
      assert.deepEqual(JSON.parse(result.text), { message: 'Unexpected error.' });
      assert.doesNotMatch(result.raw, /secret|SELECT|item_title_key|stack|at /i);
    }
    const logged = logger.entries.filter((e) => e.details && 'processError' in e.details);
    assert.deepEqual(logged.map((e) => [e.level, e.details!['surface'], e.details!['processError']]), [['error', 'rest', false], ['error', 'jsonrpc', false]]);
    assert.doesNotMatch(JSON.stringify(logged), /secret|SELECT|item_title_key/, 'by type and stack, never by message');
    assert.match(JSON.stringify(logged), /router\.test\.ts:\d+/);
  });

  it('drops the connection when a surface fails after its headers went out', async () => {
    const result = await get('/rejects-late');
    assert.equal(result.status, 200);
    assert.ok(result.closedMs !== null && result.closedMs < 1500, 'the connection was dropped');
    assert.doesNotMatch(result.raw, /secret/);
  });
});

describe('the router with no discovery document', () => {
  it('treats the discovery path like any other when MCP is switched off: 401 without a token, 404 with one', async () => {
    const route = createRouter({ mounts: [], discovery: null, tokenCheck: standInAuthenticate(), logger: memoryLogger() });
    const http_ = await listen(serverFor(route));
    try {
      assert.equal((await rawRequest(http_.port, `GET ${DISCOVERY} HTTP/1.1\r\nHost: x\r\n\r\n`, { waitMs: 1000 })).status, 401);
      assert.equal((await rawRequest(http_.port, `GET ${DISCOVERY} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer valid\r\n\r\n`, { waitMs: 1000 })).status, 404);
    } finally {
      await http_.close();
    }
  });
});
