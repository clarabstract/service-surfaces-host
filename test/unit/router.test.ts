// The router on its own, behind a real Node server, with stand-in surfaces:
// which request targets reach which surface, and what a failing surface
// sends back.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRouter, requestPath, type Mount } from '../../src/router.ts';
import { loginDiscovery } from '../../src/login-discovery.ts';
import { listen, rawRequest, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const DISCOVERY = '/.well-known/oauth-protected-resource/mcp';

/** A surface that records each target it is handed and answers 200. */
function recordingMount(path: string, seen: string[]): Mount {
  return {
    path,
    handle(req, res) {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' }).end('mounted');
    },
  };
}

describe('requestPath', () => {
  it('cuts the query string and nothing else', () => {
    assert.equal(requestPath('/graphql'), '/graphql');
    assert.equal(requestPath('/graphql?x=1'), '/graphql');
    assert.equal(requestPath('/graphql?'), '/graphql');
    assert.equal(requestPath('/x?/graphql'), '/x');
    assert.equal(requestPath('/%67raphql'), '/%67raphql');
    assert.equal(requestPath('//graphql'), '//graphql');
  });
  it('routes nothing that is not origin-form', () => {
    for (const target of ['http://127.0.0.1/graphql', 'graphql', '*', '', undefined]) assert.equal(requestPath(target), null, String(target));
  });
});

describe('the router', () => {
  let http_: Listening;
  const seen: string[] = [];
  const logger = memoryLogger();
  const discovery = loginDiscovery({ publicOrigin: 'https://wishlist.example.test', trustedIssuers: ['https://issuer.example/'], serviceName: 'media-wishlist' });

  before(async () => {
    const throwsSync: Mount = {
      path: '/throws',
      handle() {
        throw new Error('secret detail: SELECT * FROM item WHERE tenant_id = 42');
      },
    };
    const rejects: Mount = {
      path: '/rejects',
      async handle() {
        throw new Error('secret detail: duplicate key value violates unique constraint "item_title_key"');
      },
    };
    const rejectsAfterHeaders: Mount = {
      path: '/rejects-late',
      async handle(_req, res) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        throw new Error('secret detail after headers');
      },
    };
    const route = createRouter({ mounts: [recordingMount('/graphql', seen), throwsSync, rejects, rejectsAfterHeaders], discovery, logger });
    http_ = await listen(http.createServer(route));
  });
  after(async () => {
    await http_.close();
  });

  const get = async (target: string, method = 'GET', close = true) => {
    const before = seen.length;
    const result = await rawRequest(http_.port, `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${close ? 'Connection: close\r\n' : ''}\r\n`, { waitMs: 1500 });
    return { ...result, reached: seen.length > before ? seen.at(-1) : undefined };
  };

  it('sends the exact path to its surface, with or without a query string', async () => {
    for (const target of ['/graphql', '/graphql?x=1', '/graphql?', '/graphql?x=/health', '/graphql?a=/graphql/../x']) {
      const result = await get(target);
      assert.equal(result.status, 200, target);
      assert.equal(result.reached, target, target);
    }
  });

  it('answers 404 with Connection: close, and never calls a surface, for every other target', async () => {
    const targets = [
      '/',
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
    ];
    for (const target of targets) {
      const result = await get(target, 'GET', false);
      assert.equal(result.reached, undefined, `${target} reached a surface`);
      assert.equal(result.status, 404, target);
      assert.match(result.head, /\r\nconnection: close/i, target);
    }
  });

  it('answers 404 to the asterisk form, and to a POST anywhere unknown', async () => {
    assert.equal((await get('*', 'OPTIONS')).status, 404);
    assert.equal((await get('/nothing', 'POST')).status, 404);
  });

  it("never reaches a surface with a target Node's parser refuses", async () => {
    for (const target of ['/graphql#frag', '/gra phql', '/graphql\x01']) {
      const result = await get(target);
      assert.equal(result.reached, undefined, JSON.stringify(target));
      assert.ok(result.status === 400 || result.status === 404, `${JSON.stringify(target)}: ${result.status}`);
    }
  });

  it('serves the login discovery document at its path, with or without a query string, and HEAD', async () => {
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

  it('refuses other methods on the discovery document with 405', async () => {
    const result = await get(DISCOVERY, 'POST');
    assert.equal(result.status, 405);
    assert.match(result.head, /allow: GET, HEAD/i);
    assert.match(result.head, /connection: close/i);
  });

  it('never reads a body sent with the discovery document request: it closes instead', async () => {
    const head = `GET ${DISCOVERY} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000\r\n\r\n`;
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(1_000_000, 'a'), bodyDelayMs: 1000, waitMs: 2500 });
    assert.equal(result.status, 200);
    assert.match(result.head, /connection: close/i);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('answers a generic 500 when a surface throws, and logs the cause', async () => {
    for (const target of ['/throws', '/rejects']) {
      const result = await get(target);
      assert.equal(result.status, 500, target);
      assert.match(result.head, /connection: close/i);
      assert.deepEqual(JSON.parse(result.text), { message: 'Unexpected error.' });
      assert.doesNotMatch(result.raw, /secret|SELECT|item_title_key|stack|at /i);
    }
    const logged = logger.entries.filter((e) => e.message === 'request failed outside an operation');
    assert.ok(logged.some((e) => JSON.stringify(e.details).includes('SELECT * FROM item')));
    assert.ok(logged.some((e) => JSON.stringify(e.details).includes('item_title_key')));
  });

  it('drops the connection when a surface fails after its headers went out', async () => {
    const result = await get('/rejects-late');
    assert.equal(result.status, 200);
    assert.ok(result.closedMs !== null && result.closedMs < 1500, 'the connection was dropped');
    assert.doesNotMatch(result.raw, /secret/);
  });
});

describe('the router with no discovery document', () => {
  it('answers 404 at the discovery path when MCP is switched off', async () => {
    const http_ = await listen(http.createServer(createRouter({ mounts: [], discovery: null, logger: memoryLogger() })));
    try {
      const result = await rawRequest(http_.port, `GET ${DISCOVERY} HTTP/1.1\r\nHost: x\r\n\r\n`, { waitMs: 1000 });
      assert.equal(result.status, 404);
    } finally {
      await http_.close();
    }
  });
});
