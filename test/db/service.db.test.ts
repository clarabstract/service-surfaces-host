import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { Sql } from 'postgres';
import { decodeId } from 'graphql-command-runner';
import { createService, ServiceDefinitionError, TenantWallError, type Handler } from '../../src/index.ts';
import { SCHEMA_FILES, SERVICE_NAME, handlers, itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { graphql, listen, postHead, rawRequest, testCallers } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const ADD_ITEM = `
  mutation AddItem($title: String!, $kind: ItemKind!) {
    addItem(title: $title, kind: $kind) {
      item { id title kind status }
      errors { __typename ... on TitleTaken { message item { id title kind status } } }
    }
  }`;

describe('media-wishlist addItem over HTTP', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let server: http.Server;
  let http_: Awaited<ReturnType<typeof listen>>;
  const logger = memoryLogger();
  const { authenticate, seen, householdA, householdB } = testCallers(SERVICE_NAME);
  const add = (token: string | undefined, title: string, kind = 'MOVIE') => graphql(http_.url, token, ADD_ITEM, { title, kind });
  const rows = (title: string) => superuser`select tenant_id, id, title, kind, status from item where title = ${title} order by tenant_id`;

  before(async () => {
    db = await createTestDatabase('host_wishlist');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    server = await createService({
      serviceName: SERVICE_NAME,
      schemaFiles: SCHEMA_FILES,
      handlers,
      database: { url: db.url(ROLES.service), max: 4 },
      authenticate,
      logger,
    });
    http_ = await listen(server);
  });
  after(async () => {
    await http_.close();
    await db.drop();
  });

  it('adds an item for a chat caller: new, with a wire-form ID, in the caller’s household', async () => {
    const { status, body } = await add('chat-a', 'Dune (2021)');
    assert.equal(status, 200);
    assert.equal(body.errors, undefined);
    const { item, errors } = body.data.addItem;
    assert.deepEqual(errors, []);
    assert.equal(item.title, 'Dune (2021)');
    assert.equal(item.kind, 'MOVIE');
    assert.equal(item.status, 'NEW');
    assert.match(item.id, /^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    const [row] = await rows('Dune (2021)');
    assert.equal(row?.id, decodeId(item.id));
    assert.equal(row?.tenant_id, decodeId(householdA));
    assert.equal(row?.status, 'new');
  });

  it('reports the existing item, with its status, when the title is already on the list, and changes nothing', async () => {
    const first = (await add('chat-a', 'Shogun (2024) S01', 'SHOW')).body.data.addItem.item;
    await superuser`update item set status = 'searching' where id = ${decodeId(first.id)!}`;
    const { status, body } = await add('chat-a', 'Shogun (2024) S01', 'GAME');
    assert.equal(status, 200);
    assert.equal(body.data.addItem.item, null);
    assert.deepEqual(body.data.addItem.errors, [
      {
        __typename: 'TitleTaken',
        message: 'An item with exactly this title is already on the list.',
        item: { id: first.id, title: 'Shogun (2024) S01', kind: 'SHOW', status: 'SEARCHING' },
      },
    ]);
    const stored = await rows('Shogun (2024) S01');
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.kind, 'show');
  });

  it('keeps households apart: the same title in another household is a new item there', async () => {
    const a = (await add('chat-a', 'Hades')).body.data.addItem;
    const b = (await add('chat-b', 'Hades', 'GAME')).body.data.addItem;
    assert.deepEqual(a.errors, []);
    assert.deepEqual(b.errors, [], "household B can't see household A's item");
    assert.notEqual(a.item.id, b.item.id);
    const stored = await rows('Hades');
    assert.deepEqual(
      stored.map((r) => r.tenant_id).sort(),
      [decodeId(householdA), decodeId(householdB)].sort(),
    );
    const again = (await add('chat-b', 'Hades')).body.data.addItem;
    assert.equal(again.errors[0].item.id, b.item.id, 'B is told about its own item, never A’s');
  });

  it('keeps households apart under concurrent requests', async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => add(i % 2 ? 'chat-a' : 'chat-b', 'Concurrent title')),
    );
    assert.ok(results.every((r) => r.status === 200 && r.body.errors === undefined));
    const created = results.filter((r) => r.body.data.addItem.errors.length === 0);
    assert.equal(created.length, 2, 'one item per household');
    assert.equal((await rows('Concurrent title')).length, 2);
  });

  it('refuses a caller without the CHAT role as not allowed, and nothing changes', async () => {
    const { status, body } = await add('script-a', 'Refused title');
    assert.equal(status, 200);
    assert.equal(body.data, null);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].extensions.code, 'PERMISSION_DENIED');
    assert.equal((await rows('Refused title')).length, 0);
  });

  it('refuses a caller without the write scope as not allowed, whatever its roles', async () => {
    for (const token of ['chat-a-read-only', 'chat-a-other-service']) {
      const { body } = await add(token, 'No scope');
      assert.equal(body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED', token);
    }
    assert.equal((await rows('No scope')).length, 0);
  });

  it('refuses a request with no token: 401, WWW-Authenticate: Bearer, Connection: close, nothing changes', async () => {
    const { status, headers, body } = await add(undefined, 'No token');
    assert.equal(status, 401);
    assert.equal(headers.get('www-authenticate'), 'Bearer');
    assert.equal(headers.get('connection'), 'close');
    assert.equal(body.errors[0].extensions.code, 'UNAUTHENTICATED');
    assert.equal((await rows('No token')).length, 0);
  });

  it('refuses an invalid token, and a token sent only as a cookie', async () => {
    assert.equal((await add('not-a-token', 'Bad token')).status, 401);
    const cookieOnly = await graphql(http_.url, undefined, ADD_ITEM, { title: 'Cookie', kind: 'MOVIE' }, { cookie: 'token=chat-a' });
    assert.equal(cookieOnly.status, 401);
    assert.equal((await rows('Bad token')).length + (await rows('Cookie')).length, 0);
  });

  it('hands authenticate the request headers', async () => {
    seen.length = 0;
    await add('chat-a', 'Header check');
    assert.equal(seen.at(-1)?.get('authorization'), 'Bearer chat-a');
  });

  it('answers 500, masked, when authenticate itself fails, and logs why', async () => {
    const { status, headers, body } = await add('throws', 'Auth broke');
    assert.equal(status, 500);
    assert.equal(headers.get('connection'), 'close');
    assert.deepEqual(body, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    assert.ok(logger.entries.some((e) => e.message === 'authenticate failed' && JSON.stringify(e.details).includes('key fetch failed')));
  });

  it('refuses before reading any of the body: the 401 comes while the body is still held back', async () => {
    const head = postHead({ 'Content-Length': '2000000' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(2_000_000, 'a'), bodyDelayMs: 2000, waitMs: 4000 });
    assert.equal(result.status, 401);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000, `answered after ${result.firstByteMs} ms`);
    assert.ok(result.closedMs !== null && result.closedMs < 1500, 'the server closed the connection without waiting for the body');
    const socket = http_.sockets[before];
    assert.ok(socket);
    assert.equal(socket.bytesRead, Buffer.byteLength(head), 'the server read the headers and nothing more');
  });

  it('refuses before reading the body when the body is chunked, too', async () => {
    const head = postHead({ 'Transfer-Encoding': 'chunked' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: '5\r\nhello\r\n', bodyDelayMs: 2000, waitMs: 4000 });
    assert.equal(result.status, 401);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('answers 401, not 413, to a token-less request that states an over-limit length', async () => {
    const result = await rawRequest(http_.port, postHead({ 'Content-Length': String(50 * 1024 * 1024) }), { waitMs: 2000 });
    assert.equal(result.status, 401);
  });

  it('keeps the connection of an authenticated request open for the next one', async () => {
    const body = JSON.stringify({ query: ADD_ITEM, variables: { title: 'Keep-alive 1', kind: 'MOVIE' } });
    const result = await rawRequest(
      http_.port,
      postHead({ Authorization: 'Bearer chat-a', 'Content-Length': String(Buffer.byteLength(body)) }) + body,
      { waitMs: 1500 },
    );
    assert.equal(result.status, 200);
    assert.equal(result.closedMs, null, 'the server left the connection open');
    assert.doesNotMatch(result.head, /connection: close/i);
  });

  it('refuses an authenticated body over 1 MiB by its stated length, with 413, before reading it', async () => {
    const head = postHead({ Authorization: 'Bearer chat-a', 'Content-Length': String(1024 * 1024 + 1) });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(1024 * 1024 + 1, 'a'), bodyDelayMs: 2000, waitMs: 4000 });
    assert.equal(result.status, 413);
    assert.match(result.head, /connection: close/i);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
    assert.equal(JSON.parse(result.text).errors[0].extensions.code, 'REQUEST_ENTITY_TOO_LARGE');
  });

  it('accepts a body of exactly 1 MiB', async () => {
    const request = (filler: string) => JSON.stringify({ query: ADD_ITEM, variables: { title: 'Exactly', kind: 'MOVIE' }, extensions: { filler } });
    const body = request('x'.repeat(1024 * 1024 - Buffer.byteLength(request(''))));
    assert.equal(Buffer.byteLength(body), 1024 * 1024);
    const response = await fetch(`${http_.url}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer chat-a' },
      body,
    });
    assert.equal(response.status, 200, await response.text());
  });

  it('refuses an authenticated chunked body that grows past 1 MiB, and never runs the operation', async () => {
    const query = JSON.stringify({ query: ADD_ITEM, variables: { title: `Huge ${'x'.repeat(1024 * 1024)}`, kind: 'MOVIE' } });
    const chunk = Buffer.from(query);
    const chunked = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n0\r\n\r\n')]);
    const result = await rawRequest(http_.port, postHead({ Authorization: 'Bearer chat-a', 'Transfer-Encoding': 'chunked' }), {
      body: chunked,
      waitMs: 3000,
    });
    assert.notEqual(result.status, 200, `got ${result.status}`);
    assert.equal((await superuser`select count(*)::int n from item where title like 'Huge %'`)[0]?.n, 0);
    assert.equal(result.status, 413, 'answered in GraphQL’s own form for a body that is too large');
    assert.match(result.head, /connection: close/i);
    assert.equal(JSON.parse(result.text).errors[0].extensions.code, 'REQUEST_ENTITY_TOO_LARGE');
  });

  it('refuses a chunked body that crosses the limit slowly, without waiting for the rest', async () => {
    const piece = Buffer.alloc(256 * 1024, 'a');
    const chunk = Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]);
    const head = postHead({ Authorization: 'Bearer chat-a', 'Transfer-Encoding': 'chunked' });
    // 5 chunks of 256 KiB at once crosses 1 MiB; the terminating chunk never comes.
    const result = await rawRequest(http_.port, head, { body: Buffer.concat([chunk, chunk, chunk, chunk, chunk]), waitMs: 3000 });
    assert.equal(result.status, 413);
    assert.ok(result.closedMs !== null && result.closedMs < 2500, 'the server closed the connection rather than wait for the end of the body');
  });

  it('refuses multipart uploads, even with a valid token, and never runs the operation', async () => {
    const form = new FormData();
    form.set('operations', JSON.stringify({ query: ADD_ITEM, variables: { title: 'Multipart', kind: 'MOVIE' } }));
    form.set('map', '{}');
    const response = await fetch(`${http_.url}/graphql`, { method: 'POST', headers: { authorization: 'Bearer chat-a' }, body: form });
    await response.arrayBuffer();
    assert.ok(response.status >= 400 && response.status < 500, `got ${response.status}`);
    assert.equal((await rows('Multipart')).length, 0);
  });

  it('refuses a mutation sent with GET', async () => {
    const url = `${http_.url}/graphql?query=${encodeURIComponent('mutation { addItem(title: "Via GET", kind: MOVIE) { errors { __typename } } }')}`;
    const response = await fetch(url, { headers: { authorization: 'Bearer chat-a' } });
    await response.arrayBuffer();
    assert.equal(response.status, 405);
    assert.equal((await rows('Via GET')).length, 0);
  });

  it('answers an operation that is not built yet as not implemented', async () => {
    const { body } = await graphql(http_.url, 'chat-a', '{ items { items { id } } }');
    assert.equal(body.errors?.[0]?.extensions?.code, 'NOT_IMPLEMENTED');
    assert.match(body.errors?.[0]?.message, /items is not built/);
  });

  it('answers 404 for every path but /graphql, and closes the connection', async () => {
    for (const path of ['/', '/graphqlx', '/graphql/', '/health', '/api/addItem', '/.well-known/oauth-protected-resource']) {
      const response = await fetch(`${http_.url}${path}`, { method: 'POST', headers: { authorization: 'Bearer chat-a' }, body: '{}' });
      await response.arrayBuffer();
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('connection'), 'close', path);
    }
  });

  it('gives up on a request after 30 seconds', () => {
    assert.equal(server.requestTimeout, 30_000);
  });
});

describe('unexpected failures over HTTP', () => {
  let db: TestDatabase;
  let http_: Awaited<ReturnType<typeof listen>>;
  const logger = memoryLogger();
  const { authenticate } = testCallers(SERVICE_NAME);

  before(async () => {
    db = await createTestDatabase('host_failures');
    await db.migrate(itemTableSql(ROLES.service));
    const failing: Handler = async ({ tx, args }) => {
      await tx`insert into item (id, title, kind) values (gen_random_uuid(), ${args.title}, 'movie')`;
      await tx`insert into item (id, title, kind) values (gen_random_uuid(), ${args.title}, 'movie')`;
      return { item: null };
    };
    const server = await createService({
      serviceName: SERVICE_NAME,
      schemaFiles: SCHEMA_FILES,
      handlers: { ...handlers, addItem: failing },
      database: db.url(ROLES.service),
      authenticate,
      logger,
    });
    http_ = await listen(server);
  });
  after(async () => {
    await http_.close();
    await db.drop();
  });

  it('masks a database error, keeps none of its writes, and logs the cause', async () => {
    const { status, body } = await graphql(http_.url, 'chat-a', ADD_ITEM, { title: 'Twice', kind: 'MOVIE' });
    assert.equal(status, 200);
    assert.deepEqual(body.errors.map((e: { message: string; extensions: unknown }) => [e.message, e.extensions]), [
      ['Unexpected error.', { code: 'INTERNAL_SERVER_ERROR' }],
    ]);
    assert.doesNotMatch(JSON.stringify(body), /item_title_key|23505|duplicate|insert|Twice|stack/);
    const superuser = db.connect(ROLES.superuser);
    assert.equal((await superuser`select count(*)::int n from item`)[0]?.n, 0);
    const entry = logger.entries.find((e) => e.message === 'addItem failed');
    assert.equal((entry?.details?.['error'] as Record<string, unknown>)?.['constraint_name'], 'item_title_key');
  });
});

describe('createService refuses to start', () => {
  let db: TestDatabase;
  const { authenticate } = testCallers(SERVICE_NAME);
  before(async () => {
    db = await createTestDatabase('host_refusals');
    await db.migrate(itemTableSql(ROLES.service));
  });
  after(async () => {
    await db.drop();
  });

  it('naming every operation without a handler', async () => {
    const { removeItem: _r, items: _i, ...rest } = handlers;
    await assert.rejects(
      createService({ serviceName: SERVICE_NAME, schemaFiles: SCHEMA_FILES, handlers: rest, database: db.url(ROLES.service), authenticate, logger: memoryLogger() }),
      (error: unknown) => error instanceof ServiceDefinitionError && /no handler: .*items.*removeItem|no handler: .*removeItem.*items/.test(error.message),
    );
  });

  it('when the login owns the tenant table', async () => {
    await assert.rejects(
      createService({ serviceName: SERVICE_NAME, schemaFiles: SCHEMA_FILES, handlers, database: db.url(ROLES.owner), authenticate, logger: memoryLogger() }),
      (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.object === 'item'),
    );
  });

  it('when the tenant table is not forced', async () => {
    await db.migrate('ALTER TABLE item NO FORCE ROW LEVEL SECURITY');
    try {
      await assert.rejects(
        createService({ serviceName: SERVICE_NAME, schemaFiles: SCHEMA_FILES, handlers, database: db.url(ROLES.service), authenticate, logger: memoryLogger() }),
        (error: unknown) => error instanceof TenantWallError && error.message.includes('item: row-level security is not forced'),
      );
    } finally {
      await db.migrate('ALTER TABLE item FORCE ROW LEVEL SECURITY');
    }
  });
});

describe('a smaller body limit', () => {
  let db: TestDatabase;
  let http_: Awaited<ReturnType<typeof listen>>;
  const { authenticate } = testCallers(SERVICE_NAME);
  before(async () => {
    db = await createTestDatabase('host_limit');
    await db.migrate(itemTableSql(ROLES.service));
    const server = await createService({
      serviceName: SERVICE_NAME,
      schemaFiles: SCHEMA_FILES,
      handlers,
      database: db.url(ROLES.service),
      authenticate,
      maxRequestBodySize: 2048,
      logger: memoryLogger(),
    });
    http_ = await listen(server);
  });
  after(async () => {
    await http_.close();
    await db.drop();
  });

  it('is applied as configured', async () => {
    const small = await graphql(http_.url, 'chat-a', ADD_ITEM, { title: 'Small', kind: 'MOVIE' });
    assert.equal(small.status, 200);
    const big = await graphql(http_.url, 'chat-a', ADD_ITEM, { title: 'x'.repeat(3000), kind: 'MOVIE' });
    assert.equal(big.status, 413);
  });
});
