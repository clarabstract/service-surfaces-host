// One service, started from its schema, handlers and settings alone, served
// on all five surfaces: the same operations over each, and the host's part
// in each surface's refusals (routing, the body limit, 100 Continue, the
// discovery document the MCP challenge points at, switching one off).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { createService, newWireId, ServiceSettingsError, type SurfaceName } from '../../src/index.ts';
import { itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { byId, listen, post, rawRequest, type Listening } from '../support/http.ts';
import { AUDIENCE, DISCOVERY_PATH, PUBLIC_BASE_URL, READ, WRITE, settingsFor, tokens } from '../support/service-settings.ts';

const CONNECT_PREFIX = '/media_wishlist.v1.MediaWishlistService/';
const WIRE_ID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const MiB = 1024 * 1024;
/** What every MCP request carries on the 2026-07-28 revision, which needs no initialize handshake. */
const MCP_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'host-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

interface Item {
  id: string;
  title: string;
  kind: string;
  status: string;
}

/** Connect's JSON names enum values `<ENUM>_<VALUE>`; everything else uses the GraphQL value. */
const fromConnect = (item: Item): Item => ({ ...item, kind: item.kind.replace(/^ITEM_KIND_/, ''), status: item.status.replace(/^ITEM_STATUS_/, '') });

async function json(response: Response): Promise<{ status: number; headers: Headers; body: any }> {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, body };
}

/** The MCP endpoint's answer to one JSON-RPC message, read from JSON or from a one-event SSE stream. */
async function mcpMessage(response: Response): Promise<any> {
  const text = await response.text();
  if (/^text\/event-stream/.test(response.headers.get('content-type') ?? '')) {
    const data = text.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data!.slice('data: '.length));
  }
  return JSON.parse(text);
}

/**
 * Each surface's way of calling addItem and items, each answering the
 * operation's result as plain data, so the five can be compared.
 */
function surfaceCalls(url: string) {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const postJson = (path: string, token: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}${path}`, { method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const jsonRpc = async (token: string, method: string, params: Record<string, unknown>) => {
    const { status, body } = await json(await postJson('/jsonrpc', token, { jsonrpc: '2.0', id: 1, method, params }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.error, undefined, JSON.stringify(body));
    return body.result;
  };
  const mcp = async (token: string, name: string, args: Record<string, unknown>) => {
    const response = await postJson(
      '/mcp',
      token,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: MCP_META } },
      { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    );
    const message = await mcpMessage(response);
    assert.equal(response.status, 200, JSON.stringify(message));
    assert.equal(message.result?.isError, undefined, JSON.stringify(message));
    return JSON.parse(message.result.content[0].text);
  };
  const connect = async (token: string, method: string, body: Record<string, unknown>) => {
    const { status, body: answer } = await json(await postJson(`${CONNECT_PREFIX}${method}`, token, body, { 'connect-protocol-version': '1' }));
    assert.equal(status, 200, JSON.stringify(answer));
    return answer;
  };
  const rest = async (token: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => {
    const response =
      method === 'GET' ? await fetch(`${url}${path}`, { headers: bearer(token) }) : await postJson(path, token, body);
    const { status, body: answer } = await json(response);
    assert.equal(status, 200, JSON.stringify(answer));
    return answer;
  };

  return {
    graphql: {
      add: async (token: string, title: string): Promise<Item> => {
        const { status, body } = await post(url, token, byId('add-item-v1', { title, kind: 'MOVIE' }));
        assert.equal(status, 200, JSON.stringify(body));
        assert.deepEqual(body.data.addItem.errors, []);
        return body.data.addItem.item;
      },
      list: async (token: string): Promise<Item[]> => (await post(url, token, byId('items-v1'))).body.data.items.items,
    },
    rest: {
      add: async (token: string, title: string): Promise<Item> => (await rest(token, 'POST', '/api/addItem', { title, kind: 'MOVIE' })).item,
      list: async (token: string): Promise<Item[]> => (await rest(token, 'GET', '/api/items')).items,
    },
    jsonrpc: {
      add: async (token: string, title: string): Promise<Item> => (await jsonRpc(token, 'addItem', { title, kind: 'MOVIE' })).item,
      list: async (token: string): Promise<Item[]> => (await jsonRpc(token, 'items', {})).items,
    },
    mcp: {
      add: async (token: string, title: string): Promise<Item> => (await mcp(token, 'addItem', { title, kind: 'MOVIE' })).item,
      list: async (token: string): Promise<Item[]> => (await mcp(token, 'items', {})).items,
    },
    connect: {
      add: async (token: string, title: string): Promise<Item> => fromConnect((await connect(token, 'AddItem', { title, kind: 'ITEM_KIND_MOVIE' })).item),
      list: async (token: string): Promise<Item[]> => ((await connect(token, 'Items', {})).items as Item[]).map(fromConnect),
    },
  } satisfies Record<SurfaceName, unknown>;
}

/**
 * A request to each surface (and one to a path none serves), as a raw head:
 * a POST with the content type the surface takes, to `target`.
 */
const SURFACE_TARGETS: Record<SurfaceName | 'none', { target: string; unknown?: string; headers: Record<string, string> }> = {
  graphql: { target: '/graphql', headers: { 'Content-Type': 'application/json', Accept: 'application/json' } },
  rest: { target: '/api/addItem', unknown: '/api/noSuchOperation', headers: { 'Content-Type': 'application/json' } },
  jsonrpc: { target: '/jsonrpc', headers: { 'Content-Type': 'application/json' } },
  mcp: { target: '/mcp', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } },
  connect: { target: `${CONNECT_PREFIX}AddItem`, unknown: `${CONNECT_PREFIX}NoSuchMethod`, headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' } },
  none: { target: '/nowhere', headers: { 'Content-Type': 'application/json' } },
};
const SURFACES = ['graphql', 'connect', 'mcp', 'rest', 'jsonrpc'] as const;

function head(target: string, headers: Record<string, string>): string {
  const lines = [`POST ${target} HTTP/1.1`, 'Host: 127.0.0.1', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** An answer with its Date header taken out, so two can be compared. */
const comparable = (raw: string) => raw.replace(/\r\ndate: [^\r]*/i, '');

describe('one service on all five surfaces', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let issuer: LocalIssuer;
  let http_: Listening;
  let token: ReturnType<typeof tokens>;
  let calls: ReturnType<typeof surfaceCalls>;
  let chat: string;
  const household = newWireId();

  before(async () => {
    db = await createTestDatabase('host_surfaces');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = await startLocalIssuer({ mode: 'test' });
    token = tokens(issuer);
    chat = await token({ tenants: { [household]: ['CHAT'] } });
    http_ = await listen(await createService(settingsFor(db, issuer)));
    calls = surfaceCalls(http_.url);
  });
  after(async () => {
    await http_.close();
    await issuer.close();
    await db.drop();
  });

  it('runs the same mutation and query on every surface, against the same data', async () => {
    const added: Record<string, Item> = {};
    for (const surface of SURFACES) {
      const item = await calls[surface].add(chat, `Added over ${surface}`);
      assert.match(item.id, WIRE_ID, surface);
      assert.deepEqual({ ...item, id: '' }, { id: '', title: `Added over ${surface}`, kind: 'MOVIE', status: 'NEW' }, surface);
      added[surface] = item;
    }
    const expected = SURFACES.map((surface) => added[surface]);
    for (const surface of SURFACES) {
      assert.deepEqual(await calls[surface].list(chat), expected, `${surface} lists what every surface added, the same way`);
    }
    const [row] = await superuser`select count(*)::int n from item where title like 'Added over %'`;
    assert.equal(row?.n, 5);
  });

  it('refuses a tokenless request on every surface as unauthenticated, the same for a name that exists and one that does not', async () => {
    const answers: Record<string, string> = {};
    for (const [surface, { target, unknown, headers }] of Object.entries(SURFACE_TARGETS)) {
      const known = await rawRequest(http_.port, head(target, { ...headers, 'Content-Length': '2' }), { body: '{}', bodyDelayMs: 500, waitMs: 2000 });
      assert.equal(known.status, 401, surface);
      assert.match(known.head, /\r\nconnection: close/i, surface);
      assert.match(known.head, /\r\nwww-authenticate: Bearer/i, surface);
      answers[surface] = comparable(known.raw);
      if (unknown) {
        const missing = await rawRequest(http_.port, head(unknown, { ...headers, 'Content-Length': '2' }), { body: '{}', bodyDelayMs: 500, waitMs: 2000 });
        assert.equal(comparable(missing.raw), answers[surface], `${surface}: ${unknown} is refused exactly like ${target}`);
      }
    }
    assert.equal(answers['none'], comparable((await rawRequest(http_.port, head('/api', { 'Content-Length': '2' }), { body: '{}', bodyDelayMs: 500, waitMs: 2000 })).raw));
    const [row] = await superuser`select count(*)::int n from item where title like 'Tokenless%'`;
    assert.equal(row?.n, 0);
  });

  it('refuses a body over the limit on every surface from its stated length, before reading any of it', async () => {
    for (const surface of SURFACES) {
      const { target, headers } = SURFACE_TARGETS[surface];
      const sent = head(target, { ...headers, Authorization: `Bearer ${chat}`, 'Content-Length': String(MiB + 1) });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, sent, { body: Buffer.alloc(MiB + 1, 'a'), bodyDelayMs: 1500, waitMs: 3000 });
      // Connect's code for it is resource_exhausted, which the Connect protocol sends as 429.
      assert.equal(result.status, surface === 'connect' ? 429 : 413, surface);
      assert.match(result.head, /\r\nconnection: close/i, surface);
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(sent), `${surface}: the server read the headers and nothing more`);
    }
  });

  it('sends no 100 Continue to a tokenless request that expects one, on any surface or elsewhere', async () => {
    for (const [surface, { target, headers }] of Object.entries(SURFACE_TARGETS)) {
      const sent = head(target, { ...headers, 'Content-Length': '500000', Expect: '100-continue' });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, sent, { body: Buffer.alloc(500_000, 'a'), bodyOnContinue: true, waitMs: 2500 });
      assert.equal(result.status, 401, surface);
      assert.doesNotMatch(result.raw, /100 Continue/, surface);
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(sent), `${surface}: the server read the headers and nothing more`);
    }
  });

  it('sends 100 Continue, then runs the call, once a surface has checked a valid token', async () => {
    const bodies: Record<SurfaceName, unknown> = {
      graphql: byId('items-v1'),
      rest: { title: 'Continued over rest', kind: 'MOVIE' },
      jsonrpc: { jsonrpc: '2.0', id: 1, method: 'items', params: {} },
      mcp: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MCP_META } },
      connect: { title: 'Continued over connect', kind: 'ITEM_KIND_MOVIE' },
    };
    const extra: Partial<Record<SurfaceName, Record<string, string>>> = {
      mcp: { 'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' },
    };
    for (const surface of SURFACES) {
      const { target, headers } = SURFACE_TARGETS[surface];
      const body = JSON.stringify(bodies[surface]);
      const sent = head(target, { ...headers, ...extra[surface], Authorization: `Bearer ${chat}`, 'Content-Length': String(Buffer.byteLength(body)), Expect: '100-continue', Connection: 'close' });
      const result = await rawRequest(http_.port, sent, { body, bodyOnContinue: true, waitMs: 4000 });
      assert.equal(result.status, 100, surface);
      assert.match(result.raw, /\r\n\r\nHTTP\/1\.1 200 /, `${surface}: ${result.raw.slice(0, 300)}`);
    }
  });

  it("serves the discovery document the MCP surface's 401 challenge points at, naming the MCP endpoint as the resource", async () => {
    const challenge = await fetch(`${http_.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    await challenge.arrayBuffer();
    assert.equal(challenge.status, 401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate') ?? '')?.[1];
    assert.equal(metadataUrl, `${PUBLIC_BASE_URL}${DISCOVERY_PATH}`, 'at the public address the settings give');
    assert.match(challenge.headers.get('www-authenticate') ?? '', new RegExp(`scope="${READ} ${WRITE}"`));
    const document = await (await fetch(`${http_.url}${new URL(metadataUrl!).pathname}`)).json();
    assert.equal(document.resource, AUDIENCE);
    assert.equal(new URL(document.resource).pathname, '/mcp', 'the resource is the endpoint that challenged');
    assert.deepEqual(document.authorization_servers, [issuer.issuer]);
    assert.deepEqual(document.scopes_supported, [READ, WRITE]);
  });

  it('serves the REST surface\'s OpenAPI document, with a token only', async () => {
    const { status, body } = await json(await fetch(`${http_.url}/api/openapi.json`, { headers: { authorization: `Bearer ${chat}` } }));
    assert.equal(status, 200);
    assert.equal(body.openapi, '3.1.0');
    assert.equal(body.info.title, 'media-wishlist');
    const tokenless = await fetch(`${http_.url}/api/openapi.json`);
    await tokenless.arrayBuffer();
    assert.equal(tokenless.status, 401);
  });
});

describe('switching a surface off', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let chat: string;
  before(async () => {
    db = await createTestDatabase('host_surface_off');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  for (const off of SURFACES) {
    it(`makes ${off}'s address like an unknown path, and leaves the others on`, async () => {
      const http_ = await listen(await createService(settingsFor(db, issuer, { surfaces: { [off]: false } })));
      try {
        const nowhere = await rawRequest(http_.port, head('/nowhere', { 'Content-Length': '0' }), { waitMs: 1500 });
        const { target, unknown, headers } = SURFACE_TARGETS[off];
        for (const path of [target, ...(unknown ? [unknown] : [])]) {
          const tokenless = await rawRequest(http_.port, head(path, { ...headers, 'Content-Length': '0' }), { waitMs: 1500 });
          assert.equal(comparable(tokenless.raw), comparable(nowhere.raw), `${path} without a token`);
          const withToken = await rawRequest(http_.port, head(path, { ...headers, Authorization: `Bearer ${chat}`, 'Content-Length': '0' }), { waitMs: 1500 });
          assert.equal(withToken.status, 404, `${path} with a token`);
        }
        const calls = surfaceCalls(http_.url);
        for (const on of SURFACES.filter((s) => s !== off)) assert.ok(Array.isArray(await calls[on].list(chat)), `${on} is still on`);
      } finally {
        await http_.close();
      }
    });
  }

  it('refuses to start with Connect on and no Connect descriptor, naming the setting and the switch', async () => {
    for (const connect of [undefined, {}]) {
      await assert.rejects(createService(settingsFor(db, issuer, { connect: connect as never })), (error: unknown) => {
        assert.ok(error instanceof ServiceSettingsError);
        assert.deepEqual(error.problems.length, 1);
        assert.match(error.message, /connect\.service must be the service descriptor/);
        assert.match(error.message, /surfaces: \{ connect: false \}/);
        return true;
      });
    }
    const http_ = await listen(await createService(settingsFor(db, issuer, { connect: undefined, surfaces: { connect: false } })));
    try {
      assert.ok(Array.isArray(await surfaceCalls(http_.url).rest.list(chat)), 'with Connect off it needs none');
    } finally {
      await http_.close();
    }
  });
});
