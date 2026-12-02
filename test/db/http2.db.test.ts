// startService: the same service on an HTTP/1.1 listener and an HTTP/2
// listener (cleartext, prior knowledge) in one process, on either alone, and
// what the HTTP/2 listener does that HTTP/1.1 does differently: a refusal
// ends its stream and keeps the session, native gRPC, the two timeouts and
// the server's limits.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { Sql } from 'postgres';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { createService, newWireId, startService, ServiceSettingsError, type RunningService, type ServiceSettings, type SurfaceName } from '../../src/index.ts';
import { createHttp2Listener, HTTP2_IDLE_SESSION_TIMEOUT_MS, HTTP2_SERVER_OPTIONS } from '../../src/http2-listener.ts';
import { MediaWishlistService, handlers, itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { byId } from '../support/http.ts';
import { FRAME, accepts, http2Call, http2Session, json, meterBodies, openStreams, portOf, rawSession, text, until, type Http2Answer, type Metered } from '../support/http2.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { DISCOVERY_PATH, READ, settingsFor, tokens } from '../support/service-settings.ts';

const { NGHTTP2_NO_ERROR, NGHTTP2_CANCEL, NGHTTP2_FLOW_CONTROL_ERROR } = http2.constants;
const CONNECT_PREFIX = '/media_wishlist.v1.MediaWishlistService/';
const KiB = 1024;
const MiB = 1024 * KiB;
const MCP_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'host-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' };
const SURFACES = ['graphql', 'connect', 'mcp', 'rest', 'jsonrpc'] as const;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Both listeners on free loopback ports, unless the overrides say otherwise. */
const start = (db: TestDatabase, issuer: LocalIssuer, overrides: Partial<ServiceSettings> = {}) =>
  startService(settingsFor(db, issuer, { http1Port: 0, http2Port: 0, listenHost: '127.0.0.1', ...overrides }));

interface Item {
  id: string;
  title: string;
  kind: string;
  status: string;
}

/** A request and its answer, whichever HTTP version carries it. */
type Send = (method: string, path: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; contentType: string; text: string }>;

const overHttp1 = (port: number): Send => async (method, path, headers, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  return { status: response.status, contentType: response.headers.get('content-type') ?? '', text: await response.text() };
};
const overHttp2 = (session: http2.ClientHttp2Session): Send => async (method, path, headers, body) => {
  const answer = await http2Call(session, method, path, headers, body === undefined ? {} : { body });
  return { status: answer.status!, contentType: String(answer.headers['content-type'] ?? ''), text: text(answer) };
};

const fromConnect = (item: Item): Item => ({ ...item, kind: item.kind.replace(/^ITEM_KIND_/, ''), status: item.status.replace(/^ITEM_STATUS_/, '') });

/** addItem and items on each surface, each giving the operation's result as plain data. */
function surfaceCalls(send: Send) {
  const post = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
    const answer = await send('POST', path, { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, JSON.stringify(body));
    assert.equal(answer.status, 200, `${path}: ${answer.text}`);
    return answer;
  };
  const jsonRpc = async (token: string, method: string, params: object) => JSON.parse((await post('/jsonrpc', token, { jsonrpc: '2.0', id: 1, method, params })).text).result;
  const mcp = async (token: string, name: string, args: object) => {
    const answer = await post('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: MCP_META } }, { ...MCP_HEADERS, 'mcp-name': name });
    const message = /^text\/event-stream/.test(answer.contentType) ? answer.text.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length) : answer.text;
    return JSON.parse(JSON.parse(message).result.content[0].text);
  };
  const connect = async (token: string, method: string, body: object) => JSON.parse((await post(`${CONNECT_PREFIX}${method}`, token, body, { 'connect-protocol-version': '1' })).text);
  const graphql = async (token: string, id: string, variables?: Record<string, unknown>) =>
    JSON.parse((await post('/graphql', token, byId(id, variables), { accept: 'application/graphql-response+json, application/json' })).text).data;
  return {
    graphql: {
      add: async (token: string, title: string): Promise<Item> => (await graphql(token, 'add-item-v1', { title, kind: 'MOVIE' })).addItem.item,
      list: async (token: string): Promise<Item[]> => (await graphql(token, 'items-v1')).items.items,
    },
    rest: {
      add: async (token: string, title: string): Promise<Item> => JSON.parse((await post('/api/addItem', token, { title, kind: 'MOVIE' })).text).item,
      list: async (token: string): Promise<Item[]> => {
        const answer = await send('GET', '/api/items', { authorization: `Bearer ${token}` });
        assert.equal(answer.status, 200, answer.text);
        return JSON.parse(answer.text).items;
      },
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

/** A POST to each surface, to native gRPC on Connect's address, and to a path no surface serves, with the headers that surface takes. */
const TARGETS: Record<SurfaceName | 'grpc' | 'none', { path: string; headers: Record<string, string> }> = {
  graphql: { path: '/graphql', headers: { 'content-type': 'application/json', accept: 'application/json' } },
  rest: { path: '/api/addItem', headers: { 'content-type': 'application/json' } },
  jsonrpc: { path: '/jsonrpc', headers: { 'content-type': 'application/json' } },
  mcp: { path: '/mcp', headers: { 'content-type': 'application/json', ...MCP_HEADERS, 'mcp-name': 'addItem' } },
  connect: { path: `${CONNECT_PREFIX}AddItem`, headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' } },
  grpc: { path: `${CONNECT_PREFIX}AddItem`, headers: { 'content-type': 'application/grpc', te: 'trailers' } },
  none: { path: '/nowhere', headers: { 'content-type': 'application/json' } },
};
const TARGET_NAMES = Object.keys(TARGETS) as (keyof typeof TARGETS)[];

/** An addItem call's body in the form each surface reads, its title padded to `size` bytes. */
function addItemBody(surface: keyof typeof TARGETS, title: string, size = 0): Buffer {
  const padded = title + 'x'.repeat(Math.max(0, size - title.length));
  const args = { title: padded, kind: 'MOVIE' };
  switch (surface) {
    case 'graphql':
      return Buffer.from(JSON.stringify(byId('add-item-v1', args)));
    case 'jsonrpc':
      return Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'addItem', params: args }));
    case 'mcp':
      return Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'addItem', arguments: args, _meta: MCP_META } }));
    case 'connect':
      return Buffer.from(JSON.stringify({ title: padded, kind: 'ITEM_KIND_MOVIE' }));
    case 'grpc':
      return envelope(message('addItem', { title: padded, kind: 1 }));
    default:
      return Buffer.from(JSON.stringify(args));
  }
}

// --- Native gRPC by hand: Node's HTTP/2 client and length-prefixed protobuf messages.

type MethodName = keyof typeof MediaWishlistService.method;
const methodOf = (name: MethodName) => MediaWishlistService.method[name];
const rpcPath = (name: string) => `${CONNECT_PREFIX}${name.charAt(0).toUpperCase()}${name.slice(1)}`;
const message = (name: MethodName, init: object): Buffer => Buffer.from(toBinary(methodOf(name).input, create(methodOf(name).input, init as never)));

/** A gRPC length-prefixed message: one flag byte (1 is compressed), four bytes of length, the message. */
function envelope(payload: Buffer, flags = 0): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(flags, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

interface GrpcAnswer {
  http: Http2Answer;
  /** grpc-status, from the trailers, or from the headers of a trailers-only answer. */
  status: number;
  grpcMessage: string;
  trailersOnly: boolean;
  /** The response message, when one came. */
  message: any;
  /** grpc-status-details-bin, decoded from base64 to latin1 text: the detail's type name and fields are readable in it. */
  details: string;
}

async function grpc(session: http2.ClientHttp2Session, token: string | undefined, name: string, body: Buffer, headers: Record<string, string> = {}): Promise<GrpcAnswer> {
  const answer = await http2Call(session, 'POST', rpcPath(name), { 'content-type': 'application/grpc', te: 'trailers', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, { body });
  const from = answer.trailers ?? answer.headers;
  const method = (MediaWishlistService.method as Record<string, (typeof MediaWishlistService.method)[MethodName]>)[name];
  return {
    http: answer,
    status: Number(from['grpc-status']),
    grpcMessage: decodeURIComponent(String(from['grpc-message'] ?? '')),
    trailersOnly: answer.trailers === null,
    message: answer.body.length > 5 && method ? fromBinary(method.output, answer.body.subarray(5, 5 + answer.body.readUInt32BE(1))) : undefined,
    details: Buffer.from(String(from['grpc-status-details-bin'] ?? ''), 'base64').toString('latin1'),
  };
}

describe('one service on an HTTP/1.1 listener and an HTTP/2 listener', () => {
  // Short, so the streams Node keeps (see keptByNode) are let go of while the suite runs; long enough for every call here.
  const REQUEST_TIMEOUT_SECONDS = 8;
  let db: TestDatabase;
  let superuser: Sql;
  let issuer: LocalIssuer;
  let service: RunningService;
  let session: http2.ClientHttp2Session;
  let metered: Metered[];
  let open: ReturnType<typeof openStreams>;
  let chat: string;
  let readOnly: string;
  /**
   * Streams Node itself keeps after they were answered and reset: Yoga and connect-node leave a request paused, part
   * of its body unread, when a body with no stated length passes the limit. The listener lets go of them at the
   * request timeout; the last test here and 'the HTTP/2 timeouts' check that.
   */
  const keptByNode = new Set<http2.ServerHttp2Stream>();
  const stillOpen = () => [...open.keys()].filter((stream) => !keptByNode.has(stream));
  /** Every other stream the server was given has been let go of. */
  const noStreamLeftOpen = async (when: string) =>
    assert.ok(await until(() => stillOpen().length === 0, 1000), `${when}: still open on the server: ${stillOpen().map((stream) => open.get(stream)).join(', ')}`);
  const serverSessions: http2.ServerHttp2Session[] = [];
  const logger = memoryLogger();
  const warnings: string[] = [];
  const onWarning = (warning: Error) => warnings.push(warning.message);
  const household = newWireId();
  const count = async (like: string) => (await superuser`select count(*)::int n from item where title like ${like}`)[0]!.n as number;
  const bearer = () => ({ authorization: `Bearer ${chat}` });

  before(async () => {
    db = await createTestDatabase('host_http2');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [household]: ['CHAT'] } });
    readOnly = await tokens(issuer)({ tenants: { [household]: ['CHAT'] }, scopes: [READ] });
    process.on('warning', onWarning);
    service = await start(db, issuer, { logger, requestTimeoutSeconds: REQUEST_TIMEOUT_SECONDS });
    service.http2!.on('session', (s) => serverSessions.push(s));
    metered = meterBodies(service.http2!);
    open = openStreams(service.http2!);
    session = http2Session(portOf(service.http2!));
  });
  after(async () => {
    process.off('warning', onWarning);
    session.destroy();
    await service.close();
    await issuer.close();
    await db.drop();
  });

  it('listens for each protocol on its own port, and neither port speaks the other', async () => {
    assert.ok(service.http1 instanceof http.Server);
    assert.notEqual(portOf(service.http1!), portOf(service.http2!));
    // HTTP/1.1 to the HTTP/2 port: no HTTP/1.1 answer, Upgrade or not, and the connection is closed.
    for (const upgrade of ['', 'Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\n']) {
      const got = await new Promise<string>((resolve) => {
        const socket = net.connect(portOf(service.http2!), '127.0.0.1');
        let raw = '';
        socket.on('data', (chunk) => (raw += chunk.toString('latin1')));
        socket.on('error', () => {});
        socket.on('close', () => resolve(raw));
        socket.write(`GET ${DISCOVERY_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`);
        setTimeout(() => socket.destroy(), 2000);
      });
      assert.doesNotMatch(got, /HTTP\/1\.1/, 'no HTTP/1.1 answer, and no 101 Switching Protocols');
    }
    // HTTP/2 to the HTTP/1.1 port: no session.
    const wrong = http2.connect(`http://127.0.0.1:${portOf(service.http1!)}`);
    const failed = await new Promise<boolean>((resolve) => {
      wrong.on('error', () => resolve(true));
      wrong.on('close', () => resolve(true));
      wrong.on('remoteSettings', () => resolve(false));
      setTimeout(() => resolve(false), 2000);
    });
    wrong.destroy();
    assert.equal(failed, true);
  });

  it('runs the same mutation and query on every surface over HTTP/2, and both listeners serve the same data', async () => {
    const sessionsBefore = serverSessions.length;
    const two = surfaceCalls(overHttp2(session));
    const one = surfaceCalls(overHttp1(portOf(service.http1!)));
    const added: Item[] = [];
    for (const surface of SURFACES) {
      added.push(await two[surface].add(chat, `Added over HTTP/2 ${surface}`));
      added.push(await one[surface].add(chat, `Added over HTTP/1.1 ${surface}`));
    }
    assert.deepEqual(added.map((item) => item.title), SURFACES.flatMap((surface) => [`Added over HTTP/2 ${surface}`, `Added over HTTP/1.1 ${surface}`]));
    for (const surface of SURFACES) {
      assert.deepEqual(await two[surface].list(chat), added, `${surface} over HTTP/2 lists what both listeners added`);
      assert.deepEqual(await one[surface].list(chat), added, `${surface} over HTTP/1.1 lists what both listeners added`);
    }
    assert.equal(await count('Added over HTTP/%'), 10);
    assert.equal(serverSessions.length, sessionsBefore, 'every HTTP/2 call went over the one session');
    await noStreamLeftOpen('after the calls');
  });

  it('serves the login discovery document over HTTP/2 without a token, and the OpenAPI document with one', async () => {
    const document = await http2Call(session, 'GET', DISCOVERY_PATH);
    assert.equal(document.status, 200);
    assert.equal(new URL(json(document).resource).pathname, '/mcp');
    assert.equal((await http2Call(session, 'HEAD', DISCOVERY_PATH)).status, 200);
    const openapi = await http2Call(session, 'GET', '/api/openapi.json', bearer());
    assert.deepEqual([openapi.status, json(openapi).openapi], [200, '3.1.0']);
    assert.equal((await http2Call(session, 'GET', '/nowhere', bearer())).status, 404);
  });

  it('refuses a call without a token on every surface, on its stream alone: the session stays open and the next call on it runs', async () => {
    const sessionsBefore = serverSessions.length;
    for (const target of TARGET_NAMES) {
      const { path, headers } = TARGETS[target];
      const from = metered.length;
      // The client states a large body and keeps sending it.
      const answer = await http2Call(session, 'POST', path, { ...headers, 'content-length': String(64 * MiB) }, { keepSending: addItemBody(target, 'Tokenless over HTTP/2', 16 * KiB) });
      if (target === 'grpc') {
        assert.deepEqual([answer.status, answer.headers['grpc-status'], answer.trailers], [200, '16', null], 'gRPC: unauthenticated, trailers-only');
        assert.equal(answer.headers['www-authenticate'], 'Bearer');
      } else {
        assert.equal(answer.status, 401, target);
        assert.match(String(answer.headers['www-authenticate']), /^Bearer/, target);
      }
      assert.equal(answer.headers['connection'], undefined, target);
      assert.equal(answer.rstCode, NGHTTP2_NO_ERROR, `${target}: the stream was reset with NO_ERROR after the answer`);
      assert.equal(metered[from]!.takenBeforeAnswer, 0, `${target}: none of the body was read before the answer`);
      assert.ok(metered[from]!.taken <= 128 * KiB, `${target}: ${metered[from]!.taken} bytes read and dropped after it`);
      // The same session, straight after.
      assert.ok(Array.isArray(await surfaceCalls(overHttp2(session)).rest.list(chat)), `${target}: the next call on the session runs`);
      await noStreamLeftOpen(target);
    }
    assert.equal(session.closed || session.destroyed, false);
    assert.equal(serverSessions.length, sessionsBefore, 'no new session was needed');
    assert.equal(serverSessions.at(-1)!.closed, false, 'the server sent no GOAWAY');
    assert.equal(await count('Tokenless%'), 0);
  });

  it("leaves another caller's call on the same session alone while one is refused", async () => {
    const title = 'In flight over HTTP/2';
    const body = JSON.stringify({ title, kind: 'MOVIE' });
    // Its body arrives only after the refusals.
    const inFlight = http2Call(session, 'POST', '/api/addItem', { ...bearer(), 'content-type': 'application/json' }, { body, bodyAfterMs: 400 });
    await pause(50);
    for (const target of TARGET_NAMES) {
      const { path, headers } = TARGETS[target];
      await http2Call(session, 'POST', path, headers, { keepSending: Buffer.alloc(16 * KiB, 'a') });
    }
    const answer = await inFlight;
    assert.equal(answer.status, 200, text(answer));
    assert.equal(await count(title), 1);
  });

  it('sends no 100 Continue to a call without a token, and sends it to one with a token, once checked', async () => {
    for (const target of TARGET_NAMES) {
      const { path, headers } = TARGETS[target];
      const refused = await http2Call(session, 'POST', path, { ...headers, expect: '100-continue' }, { bodyOnContinue: addItemBody(target, 'Tokenless continue') });
      assert.equal(refused.continued, false, target);
      if (target === 'none') continue;
      const served = await http2Call(session, 'POST', path, { ...headers, ...bearer(), expect: '100-continue' }, { bodyOnContinue: addItemBody(target, `Continued over HTTP/2 ${target}`) });
      assert.equal(served.continued, true, target);
      assert.equal(served.status, 200, `${target}: ${text(served)}`);
    }
    assert.equal(await count('Tokenless continue%'), 0);
    assert.equal(await count('Continued over HTTP/2 %'), TARGET_NAMES.length - 1);
  });

  it('refuses a body over maxRequestBodySize on every surface, stated or not, ends its stream, and never runs the operation', async () => {
    for (const target of TARGET_NAMES) {
      if (target === 'none') continue;
      const { path, headers } = TARGETS[target];
      const body = addItemBody(target, `Too large over HTTP/2 ${target}`, 2 * MiB);
      for (const stated of [true, false]) {
        const from = metered.length;
        const answer = await http2Call(session, 'POST', path, { ...headers, ...bearer(), ...(stated ? { 'content-length': String(body.length) } : {}) }, { body });
        const what: string = `${target}, length ${stated ? 'stated' : 'not stated'}`;
        if (target === 'grpc') assert.equal((answer.trailers ?? answer.headers)['grpc-status'], '8', `${what}: resource exhausted`);
        // Connect's code for it is resource_exhausted, which the Connect protocol sends as 429.
        else assert.equal(answer.status, target === 'connect' ? 429 : 413, what);
        assert.equal(answer.rstCode, NGHTTP2_NO_ERROR, `${what}: the stream ended`);
        if (stated) assert.equal(metered[from]!.takenBeforeAnswer, 0, `${what}: refused from the length, before any of the body was read`);
        assert.ok(metered[from]!.taken <= MiB + 512 * KiB, `${what}: read ${metered[from]!.taken} bytes, at most the limit and what was on its way`);
        if (!stated && (target === 'graphql' || target === 'connect' || target === 'grpc')) {
          await pause(100);
          for (const stream of open.keys()) keptByNode.add(stream);
        }
        await noStreamLeftOpen(what);
      }
    }
    assert.equal(await count('Too large over HTTP/2%'), 0);
    assert.equal(session.closed || session.destroyed, false, 'the session is still open');
    assert.ok(Array.isArray(await surfaceCalls(overHttp2(session)).rest.list(chat)));
  });

  describe('native gRPC', () => {
    it('answers a call with its message and status 0 in the trailers', async () => {
      const added = await grpc(session, chat, 'addItem', envelope(message('addItem', { title: 'Added over gRPC', kind: 1 })));
      assert.equal(added.http.status, 200);
      assert.match(String(added.http.headers['content-type']), /^application\/grpc/);
      assert.deepEqual([added.status, added.trailersOnly], [0, false]);
      assert.equal(added.message.item.title, 'Added over gRPC');
      const listed = await grpc(session, chat, 'items', envelope(message('items', {})));
      assert.equal(listed.status, 0);
      assert.ok(listed.message.items.some((item: Item) => item.id === added.message.item.id), 'the query sees what the mutation wrote');
      const [row] = await superuser`select count(*)::int n from item where title = 'Added over gRPC'`;
      assert.equal(row?.n, 1);
    });

    it('maps each outcome to its gRPC status', async () => {
      const taken = await grpc(session, chat, 'addItem', envelope(message('addItem', { title: 'Added over gRPC', kind: 1 })));
      assert.deepEqual([taken.status, taken.trailersOnly], [9, false], 'a declared error: failed precondition');
      assert.match(taken.details, /TitleTaken/, 'with the declared error as a detail');
      assert.match(taken.details, /Added over gRPC/, "and the detail's own fields");

      const missing = await grpc(session, chat, 'removeItem', envelope(message('removeItem', { id: newWireId() })));
      assert.deepEqual([missing.status, missing.trailersOnly], [5, false], 'not found');
      assert.match(missing.details, /NotFound/);

      const malformed = await grpc(session, chat, 'removeItem', envelope(message('removeItem', { id: 'not-an-id' })));
      assert.deepEqual([malformed.status, malformed.trailersOnly], [3, false], 'bad input: invalid argument');

      for (const [token, why] of [[undefined, 'no token'], ['garbage', 'a token that is not one']] as const) {
        const refused = await grpc(session, token, 'addItem', envelope(message('addItem', { title: 'Unauthenticated over gRPC', kind: 1 })));
        assert.deepEqual([refused.http.status, refused.status, refused.trailersOnly], [200, 16, true], `${why}: unauthenticated, trailers-only`);
        assert.equal(refused.http.headers['www-authenticate'], 'Bearer', why);
        assert.equal(refused.http.body.length, 0, why);
      }

      const denied = await grpc(session, readOnly, 'addItem', envelope(message('addItem', { title: 'Denied over gRPC', kind: 1 })));
      assert.deepEqual([denied.status, denied.trailersOnly], [7, false], 'a read-only token on a mutation: permission denied');

      const errorsBefore = logger.entries.filter((entry) => entry.level === 'error').length;
      const internal = await grpc(session, chat, 'items', envelope(message('items', { after: 'garbage' })));
      assert.deepEqual([internal.status, internal.grpcMessage, internal.trailersOnly], [13, 'Unexpected error.', false], 'a handler that throws: internal, masked');
      assert.ok(logger.entries.filter((entry) => entry.level === 'error').length > errorsBefore, 'the cause went to the log');

      const large = envelope(message('addItem', { title: 'Too large over gRPC'.padEnd(2 * MiB, 'x'), kind: 1 }));
      const stated = await grpc(session, chat, 'addItem', large, { 'content-length': String(large.length) });
      assert.deepEqual([stated.status, stated.trailersOnly], [8, true], 'over the limit by its stated length: resource exhausted, trailers-only');
      const unstated = await grpc(session, chat, 'addItem', large);
      assert.equal(unstated.status, 8, "over the limit by its message's length: resource exhausted");
      await pause(100);
      for (const stream of open.keys()) keptByNode.add(stream);

      const unknown = await grpc(session, chat, 'noSuchMethod', envelope(Buffer.alloc(0)));
      assert.deepEqual([unknown.status, unknown.trailersOnly], [12, true], 'an unknown method: unimplemented, trailers-only');
      const unknownTokenless = await grpc(session, undefined, 'noSuchMethod', envelope(Buffer.alloc(0)));
      assert.equal(unknownTokenless.status, 16, 'which a caller without a token cannot tell from a known one');

      for (const title of ['Unauthenticated over gRPC', 'Denied over gRPC', 'Too large over gRPC%']) assert.equal(await count(title), 0, title);
      assert.equal(session.closed || session.destroyed, false, 'all on one session, still open');
      await noStreamLeftOpen('after every outcome');
    });

    // Known gaps, pinned so a change shows: see the README's "Not done" list.
    it('does not enforce grpc-timeout, and names no encodings when it refuses a compressed message', async () => {
      const late = await grpc(session, chat, 'addItem', envelope(message('addItem', { title: 'Past its deadline over gRPC', kind: 1 })), { 'grpc-timeout': '1n' });
      assert.equal(late.status, 0, 'a deadline of one nanosecond did not stop the call');
      assert.equal(await count('Past its deadline over gRPC'), 1);
      const invalid = await grpc(session, chat, 'addItem', envelope(message('addItem', { title: 'Bad deadline over gRPC', kind: 1 })), { 'grpc-timeout': 'abc' });
      assert.equal(invalid.status, 3, 'a grpc-timeout that does not parse is bad input');
      const compressed = await grpc(session, chat, 'addItem', envelope(message('addItem', { title: 'Compressed over gRPC', kind: 1 }), 1), { 'grpc-encoding': 'gzip' });
      assert.equal(compressed.status, 12, 'a compressed message: unimplemented');
      assert.equal((compressed.http.trailers ?? compressed.http.headers)['grpc-accept-encoding'], undefined);
      assert.equal(compressed.http.headers['grpc-accept-encoding'], undefined);
      assert.equal(await count('% deadline over gRPC') + (await count('Compressed over gRPC')), 1);
    });
  });

  describe('a caller without a token who floods', () => {
    it('gets nothing of its body read by the service, however much it sends after the refusal, and the server holds none of it', async () => {
      for (const target of TARGET_NAMES) {
        const { path, headers } = TARGETS[target];
        const raw = await rawSession(portOf(service.http2!));
        const from = metered.length;
        try {
          raw.open(1, 'POST', path, headers);
          assert.ok(await until(() => raw.resets.has(1)), `${target}: the stream was reset`);
          assert.equal(raw.resets.get(1), NGHTTP2_NO_ERROR, target);
          assert.equal((raw.received.get(FRAME.HEADERS) ?? []).filter(([id]) => id === 1).length, 1, `${target}: after its answer`);
          // The client ignores the reset: 256 MiB on the first surface, 16 MiB on the rest.
          const total = target === TARGET_NAMES[0] ? 256 * MiB : 16 * MiB;
          globalThis.gc?.();
          const memoryBefore = process.memoryUsage();
          const written = await raw.flood(1, total);
          const memoryAfter = process.memoryUsage();
          assert.equal(written, total, `${target}: the connection took it all`);
          assert.deepEqual([metered[from]!.takenBeforeAnswer, metered[from]!.taken], [0, 0], `${target}: none of it reached the service`);
          assert.equal(raw.goaway, null, `${target}: no GOAWAY`);
          assert.equal(raw.closed, false, `${target}: the session is still open`);
          // The test's own client runs in this process too, so this is loose: nowhere near what was sent.
          const grew = memoryAfter.rss - memoryBefore.rss;
          if (total > 64 * MiB) assert.ok(grew < 64 * MiB, `the process grew by ${Math.round(grew / MiB)} MiB while ${total / MiB} MiB was sent`);
          // The same connection still serves a caller with a token.
          raw.open(3, 'GET', '/api/items', bearer(), true);
          assert.ok(await until(() => raw.body(3).toString().endsWith('}')), `${target}: a call on the same session is answered`);
          assert.ok(Array.isArray(JSON.parse(raw.body(3).toString()).items), target);
        } finally {
          raw.close();
        }
      }
      assert.equal(await count('Tokenless%'), 0);
    });

    it('gets nothing read when it floods at once, without waiting for the answer, whether Node drops the bytes or the session', async () => {
      for (const target of TARGET_NAMES) {
        const { path, headers } = TARGETS[target];
        const raw = await rawSession(portOf(service.http2!));
        const from = metered.length;
        try {
          raw.open(1, 'POST', path, headers);
          // Past the flow-control window before any answer can have come: Node may close the session for that, or
          // answer first and drop the rest. Either is fine; what matters is what the service was handed.
          await raw.flood(1, 32 * MiB);
          await until(() => raw.closed || raw.resets.has(1));
          assert.ok(raw.closed || raw.resets.has(1), `${target}: the stream or the session was ended`);
          if (raw.goaway !== null) assert.equal(raw.goaway, NGHTTP2_FLOW_CONTROL_ERROR, target);
          assert.equal(metered[from]?.takenBeforeAnswer ?? 0, 0, `${target}: none of it was read before the answer`);
          // What one read of the socket had already brought in is dropped, by Node or by the library under the surface.
          assert.ok((metered[from]?.taken ?? 0) <= 8 * MiB, `${target}: ${metered[from]?.taken} bytes read and dropped after the answer`);
        } finally {
          raw.close();
        }
        await noStreamLeftOpen(target);
      }
      assert.equal(await count('Tokenless%'), 0);
      assert.ok(Array.isArray(await surfaceCalls(overHttp2(session)).rest.list(chat)), "another caller's session is untouched");
    });
  });

  it('caps streams at 100 a session and headers at 16 KiB, and keeps Node\'s other limits as stated', async () => {
    assert.equal(session.remoteSettings.maxConcurrentStreams, 100);
    assert.equal(session.remoteSettings.maxHeaderListSize, 16 * KiB);
    assert.deepEqual(HTTP2_SERVER_OPTIONS.settings, { maxConcurrentStreams: 100, maxHeaderListSize: 16 * KiB });
    const { settings: _settings, ...rest } = HTTP2_SERVER_OPTIONS;
    assert.deepEqual(rest, { maxSessionMemory: 10, maxHeaderListPairs: 128, maxSessionInvalidFrames: 1000, maxSessionRejectedStreams: 100, streamResetBurst: 1000, streamResetRate: 33 });
    assert.equal(HTTP2_IDLE_SESSION_TIMEOUT_MS, 30_000);

    // 150 calls held open on one session by a client that ignores the limit: 100 reach the service, 50 are refused, the session is kept.
    const raw = await rawSession(portOf(service.http2!));
    const from = metered.length;
    try {
      for (let i = 0; i < 150; i++) raw.open(1 + 2 * i, 'POST', '/api/addItem', { ...bearer(), 'content-type': 'application/json' });
      assert.ok(await until(() => raw.resets.size >= 50), 'the streams over the limit were reset');
      await pause(100);
      assert.equal(metered.length - from, 100, 'the service saw 100 calls');
      assert.deepEqual([...new Set(raw.resets.values())], [http2.constants.NGHTTP2_REFUSED_STREAM], 'the rest were refused, which a client may retry');
      assert.equal(raw.closed, false);
    } finally {
      raw.close();
    }

    // Headers over the cap, on a session that has acknowledged the server's settings (this one has made calls): refused, never seen by the service.
    const before = metered.length;
    const over = await http2Call(session, 'GET', '/api/items', { ...bearer(), 'x-padding': 'p'.repeat(20 * KiB) });
    assert.deepEqual([over.status, over.rstCode], [undefined, http2.constants.NGHTTP2_ENHANCE_YOUR_CALM]);
    assert.equal(metered.length, before, 'the service never saw it');
    const fits = await http2Call(session, 'GET', '/api/items', { ...bearer(), 'x-padding': 'p'.repeat(8 * KiB) });
    assert.equal(fits.status, 200, 'headers under the cap are served, on the same session');
    await noStreamLeftOpen('after the limits');
  });

  it('lets go, at the request timeout at the latest, of the streams Node keeps after a library leaves their body half-read', async () => {
    assert.ok(keptByNode.size >= 1, 'this run had such streams');
    assert.ok(await until(() => open.size === 0, (REQUEST_TIMEOUT_SECONDS + 1) * 1000), `still open on the server: ${[...open.values()].join(', ')}`);
    assert.equal(session.closed || session.destroyed, false);
    assert.ok(Array.isArray(await surfaceCalls(overHttp2(session)).rest.list(chat)));
  });

  it("set no connection-specific header of its own on an HTTP/2 answer: Node's one warning names the MCP SDK adapter's", async () => {
    await pause(50);
    // The MCP SDK's Node adapter answers a body over the limit (no stated length) with `Connection: close` itself; Node drops it and warns once a process.
    assert.ok(warnings.length <= 1, warnings.join('\n'));
    for (const warning of warnings) assert.match(warning, /connection header is not valid/);
  });
});

describe('the HTTP/2 timeouts', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let service: RunningService;
  let session: http2.ClientHttp2Session;
  let chat: string;
  let superuser: Sql;
  const logger = memoryLogger();
  const slowItems: typeof handlers.items = async (context) => {
    await pause(2500);
    return handlers.items!(context);
  };

  before(async () => {
    db = await createTestDatabase('host_http2_timeouts');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
    service = await start(db, issuer, { requestTimeoutSeconds: 1, http1Port: undefined, handlers: { ...handlers, items: slowItems }, logger });
    session = http2Session(portOf(service.http2!));
  });
  after(async () => {
    session.destroy();
    await service.close();
    await issuer.close();
    await db.drop();
  });

  it('ends a call whose body stalls or trickles after requestTimeoutSeconds, with CANCEL, and keeps the session', async () => {
    for (const target of SURFACES) {
      const { path, headers } = TARGETS[target];
      const stalled = await http2Call(session, 'POST', path, { ...headers, authorization: `Bearer ${chat}`, 'content-length': '1000' }, { stall: '{"title":' });
      assert.equal(stalled.rstCode, NGHTTP2_CANCEL, target);
      assert.equal(stalled.status, undefined, `${target}: no answer`);
      assert.ok(stalled.ms >= 950 && stalled.ms <= 2000, `${target}: ended after ${Math.round(stalled.ms)} ms`);
    }
    // One byte every 100 ms keeps the session busy, never idle; the call is ended all the same.
    const trickled = await new Promise<{ rstCode: number; ms: number }>((resolve) => {
      const startedAt = performance.now();
      const stream = session.request({ ':method': 'POST', ':path': '/api/addItem', authorization: `Bearer ${chat}`, 'content-type': 'application/json' });
      const timer = setInterval(() => stream.write(' '), 100);
      stream.on('error', () => {});
      stream.on('close', () => {
        clearInterval(timer);
        resolve({ rstCode: stream.rstCode, ms: performance.now() - startedAt });
      });
    });
    assert.equal(trickled.rstCode, NGHTTP2_CANCEL);
    assert.ok(trickled.ms >= 950 && trickled.ms <= 2000, `ended after ${Math.round(trickled.ms)} ms`);
    assert.equal(session.closed || session.destroyed, false);
    assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /still open after the request timeout/.test(entry.message) && entry.details?.path === '/api/addItem'));
  });

  it('resets at once a HEAD without a token that carries a body it never ends, holds none of them, and logs nothing', async () => {
    const held = openStreams(service.http2!);
    const raw = await rawSession(portOf(service.http2!));
    try {
      const paths = [...SURFACES.map((surface) => TARGETS[surface].path), DISCOVERY_PATH, '/nothing/here'];
      const ids: number[] = [];
      for (let i = 0; i < 60; i++) {
        const id = 1 + 2 * i;
        ids.push(id);
        raw.open(id, 'HEAD', paths[i % paths.length]!);
        await raw.flood(id, 16 * KiB);
        // Three at a time: a client that keeps to the session's one 64 KiB window can't have more under way.
        if (i % 3 === 2) await until(() => ids.every((sent) => raw.resets.has(sent)), 500);
      }
      assert.ok(await until(() => ids.every((id) => raw.resets.has(id)), 500), `reset ${raw.resets.size} of ${ids.length} well before the request timeout`);
      for (const id of ids) assert.equal(raw.resets.get(id), NGHTTP2_NO_ERROR, `stream ${id}`);
      assert.ok(await until(() => held.size === 0, 500), `the server still holds ${held.size} streams`);
      assert.equal(raw.goaway, null);
      // Past the request timeout: nothing was left for it to end, so nothing to log.
      await pause(1300);
      assert.deepEqual(logger.entries.filter((entry) => entry.details?.method === 'HEAD'), []);
    } finally {
      raw.close();
    }
  });

  it('ends a call that is still being answered after requestTimeoutSeconds, and serves the next one on the session', async () => {
    const slow = await http2Call(session, 'GET', '/api/items', { authorization: `Bearer ${chat}` });
    assert.equal(slow.rstCode, NGHTTP2_CANCEL);
    assert.equal(slow.status, undefined);
    assert.ok(slow.ms >= 950 && slow.ms <= 2000, `ended after ${Math.round(slow.ms)} ms`);
    const added = await http2Call(session, 'POST', '/api/addItem', { authorization: `Bearer ${chat}`, 'content-type': 'application/json' }, { body: JSON.stringify({ title: 'After a timeout', kind: 'MOVIE' }) });
    assert.equal(added.status, 200, text(added));
    assert.equal((await superuser`select count(*)::int n from item where title = 'After a timeout'`)[0]?.n, 1);
  });

  describe('an idle session', () => {
    const listening = async (idleSessionTimeoutMs: number, requestTimeoutMs: number) => {
      const listener = createHttp2Listener(() => {}, { idleSessionTimeoutMs, requestTimeoutMs, logger: memoryLogger() });
      await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', resolve));
      return listener;
    };

    it('is closed with a GOAWAY once nothing has happened on it for the idle timeout', async () => {
      const listener = await listening(500, 5000);
      const startedAt = performance.now();
      const raw = await rawSession(portOf(listener.server));
      try {
        assert.ok(await until(() => raw.closed, 3000), 'the connection was closed');
        const ms = performance.now() - startedAt;
        assert.ok(ms >= 450 && ms <= 1500, `closed after ${Math.round(ms)} ms`);
        assert.equal(raw.goaway, NGHTTP2_NO_ERROR);
      } finally {
        raw.close();
        await listener.close();
      }
    });

    it('with a call still open on it is told to go away, and closed once that call ends or is ended by the request timeout', async () => {
      const listener = await listening(400, 1200);
      const startedAt = performance.now();
      const raw = await rawSession(portOf(listener.server));
      try {
        raw.open(1, 'POST', '/never-answered');
        assert.ok(await until(() => raw.goaway !== null, 2000));
        assert.equal(raw.goaway, NGHTTP2_NO_ERROR);
        assert.equal(raw.closed, false, 'the call in flight keeps the connection');
        assert.ok(await until(() => raw.closed, 3000), 'the connection was closed');
        const ms = performance.now() - startedAt;
        assert.equal(raw.resets.get(1), NGHTTP2_CANCEL);
        assert.ok(ms >= 1150 && ms <= 2500, `closed after ${Math.round(ms)} ms`);
      } finally {
        raw.close();
        await listener.close();
      }
    });

    it('is not closed while calls keep coming', async () => {
      const listener = await listening(400, 5000);
      listener.server.removeAllListeners('request');
      listener.server.on('request', (_req, res) => res.end('ok'));
      const client = http2Session(portOf(listener.server));
      try {
        for (let i = 0; i < 6; i++) {
          assert.equal((await http2Call(client, 'GET', '/')).status, 200);
          await pause(200);
        }
        assert.equal(client.closed || client.destroyed, false);
      } finally {
        client.destroy();
        await listener.close();
      }
    });
  });
});

describe('startService', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let issuer: LocalIssuer;
  let chat: string;
  const poolConnections = async () =>
    (await superuser`select count(*)::int n from pg_stat_activity where datname = ${db.name} and usename = ${ROLES.service}`)[0]!.n as number;

  before(async () => {
    db = await createTestDatabase('host_start');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  it('serves HTTP/2 only, with no HTTP/1.1 listener at all', async () => {
    const service = await start(db, issuer, { http1Port: undefined });
    const session = http2Session(portOf(service.http2!));
    try {
      assert.equal(service.http1, null);
      const calls = surfaceCalls(overHttp2(session));
      for (const surface of SURFACES) assert.equal((await calls[surface].add(chat, `HTTP/2 only, ${surface}`)).title, `HTTP/2 only, ${surface}`);
      assert.equal((await calls.rest.list(chat)).length, 5);
      assert.equal((await http2Call(session, 'GET', DISCOVERY_PATH)).status, 200, 'the discovery document too');
    } finally {
      session.destroy();
      await service.close();
    }
  });

  it('serves HTTP/1.1 only, with no HTTP/2 listener at all', async () => {
    const service = await start(db, issuer, { http2Port: undefined });
    try {
      assert.equal(service.http2, null);
      assert.ok(Array.isArray(await surfaceCalls(overHttp1(portOf(service.http1!))).rest.list(chat)));
    } finally {
      await service.close();
    }
  });

  it('closes both listeners and the database pool', async () => {
    const service = await start(db, issuer);
    const ports = [portOf(service.http1!), portOf(service.http2!)];
    const session = http2Session(ports[1]!);
    await surfaceCalls(overHttp1(ports[0]!)).rest.list(chat);
    await surfaceCalls(overHttp2(session)).rest.list(chat);
    assert.ok((await poolConnections()) > 0);
    // An open session with no call in flight doesn't hold it up.
    await service.close();
    assert.deepEqual([await accepts(ports[0]!), await accepts(ports[1]!)], [false, false]);
    assert.ok(await until(() => session.closed || session.destroyed), 'the open session was closed');
    assert.equal(await poolConnections(), 0, 'the pool was ended');
  });

  it('lets a call in flight on each listener finish when it closes', async () => {
    const slow: typeof handlers.items = async (context) => {
      await pause(400);
      return handlers.items!(context);
    };
    const service = await start(db, issuer, { handlers: { ...handlers, items: slow } });
    const session = http2Session(portOf(service.http2!));
    const one = surfaceCalls(overHttp1(portOf(service.http1!))).rest.list(chat);
    const two = surfaceCalls(overHttp2(session)).rest.list(chat);
    await pause(100);
    await service.close();
    assert.ok(Array.isArray(await one));
    assert.ok(Array.isArray(await two));
    session.destroy();
  });

  it('closes within the request timeout though an HTTP/1.1 client never finishes its request, with or without a token', async () => {
    for (const request of [`POST /api/addItem HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nAuthorization: Bearer ${chat}\r\nContent-Length: 100\r\n\r\n{"title":`, 'POST /api/addItem HTTP/1.1\r\nHost: x\r\n']) {
      const service = await start(db, issuer, { requestTimeoutSeconds: 1 });
      const socket = net.connect(portOf(service.http1!), '127.0.0.1');
      socket.on('error', () => {});
      const gone = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      socket.write(request);
      await pause(200);
      const startedAt = performance.now();
      await service.close();
      const ms = performance.now() - startedAt;
      assert.ok(ms >= 900 && ms <= 2500, `closed after ${Math.round(ms)} ms`);
      await gone;
      assert.equal(await poolConnections(), 0, 'the pool was ended');
    }
  });

  it('closes once however often it is asked: a second close() does not end the pool under a call in flight', async () => {
    const slow: typeof handlers.items = async (context) => {
      await pause(400);
      return handlers.items!(context);
    };
    const service = await start(db, issuer, { handlers: { ...handlers, items: slow } });
    const session = http2Session(portOf(service.http2!));
    const one = surfaceCalls(overHttp1(portOf(service.http1!))).rest.list(chat);
    const two = surfaceCalls(overHttp2(session)).rest.list(chat);
    await pause(100);
    const first = service.close();
    const second = service.close();
    assert.equal(second, first, 'the one promise');
    let secondDone = false;
    void second.then(() => (secondDone = true));
    assert.ok(Array.isArray(await one));
    assert.ok(Array.isArray(await two));
    assert.equal(secondDone, false, 'not resolved before the calls were answered');
    await first;
    await service.close();
    assert.equal(await poolConnections(), 0);
    session.destroy();
  });

  it('refuses to start with no port, with one port for both, or with a port that is not one, and opens no pool', async () => {
    const problemsOf = async (overrides: Partial<ServiceSettings>) => {
      try {
        const service = await startService(settingsFor(db, issuer, { listenHost: '127.0.0.1', ...overrides }));
        await service.close();
        return [];
      } catch (error) {
        assert.ok(error instanceof ServiceSettingsError, String(error));
        return [...error.problems];
      }
    };
    assert.deepEqual(await problemsOf({}), ['nothing would be served: set http1Port (HTTP/1.1), http2Port (HTTP/2), or both']);
    assert.deepEqual(await problemsOf({ http1Port: 8080, http2Port: 8080 }), ['http1Port and http2Port are both 8080: HTTP/1.1 and HTTP/2 are served on two ports, never one']);
    for (const bad of [-1, 65536, 80.5, '8080', null, true]) {
      for (const name of ['http1Port', 'http2Port']) {
        const problems = await problemsOf({ [name]: bad as never });
        assert.ok(problems.some((problem) => problem.startsWith(`${name} must be a port number from 0 to 65535`)), `${name}: ${JSON.stringify(bad)}: ${problems.join('; ')}`);
      }
    }
    assert.match((await problemsOf({ http2Port: 0, listenHost: '' })).join('\n'), /listenHost must be the address to listen on/);
    assert.equal(await poolConnections(), 0);
  });

  it('leaves listening to startService: createService refuses the ports and listenHost, and still returns the HTTP/1.1 server without them', async () => {
    for (const ports of [{ http1Port: 0 }, { http2Port: 0 }, { listenHost: '127.0.0.1' }]) {
      await assert.rejects(createService(settingsFor(db, issuer, ports)), (error: unknown) => {
        assert.ok(error instanceof ServiceSettingsError);
        assert.match(error.message, /http1Port, http2Port and listenHost are startService's settings/);
        return true;
      });
    }
    const server = await createService(settingsFor(db, issuer));
    assert.ok(server instanceof http.Server);
    assert.equal(server.listening, false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('stops, with nothing left listening and the pool ended, when either listener cannot take its port', async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const inUse = (taken.address() as net.AddressInfo).port;
    const free = net.createServer();
    await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
    const other = (free.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    try {
      for (const ports of [{ http1Port: other, http2Port: inUse }, { http1Port: inUse, http2Port: other }]) {
        await assert.rejects(startService(settingsFor(db, issuer, { ...ports, listenHost: '127.0.0.1' })), (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE', JSON.stringify(ports));
        assert.equal(await accepts(other), false, 'the listener that did start was closed');
        assert.equal(await poolConnections(), 0, 'the pool was ended');
      }
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});
