// media-wishlist-service served end to end: real HTTP, real tokens from
// jwt-tenant-auth's local issuer, the real GraphQL surface and command
// runner, and an embedded PostgreSQL 18.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type http from 'node:http';
import net from 'node:net';
import type { Sql } from 'postgres';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import {
  createService,
  badInput,
  decodeId,
  newWireId,
  ServiceDefinitionError,
  ServiceSettingsError,
  TenantWallError,
  type Handler,
  type ServiceSettings,
} from '../../src/index.ts';
import { SERVER_OPTIONS } from '../../src/create-service.ts';
import { SCHEMA_FILES, SERVICE_NAME, handlers, itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, PACKAGE_ROOT, ROLES, type TestDatabase } from '../support/cluster.ts';
import { byId, chunk, exchange, listen, post, rawRequest, requestHead, type Listening } from '../support/http.ts';
import { httpsIssuer, keysFetch, type HttpsIssuer } from '../support/https-issuer.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const PUBLIC_BASE_URL = 'https://wishlist.example.test';
/** The service's one audience: its MCP endpoint's address. */
const AUDIENCE = `${PUBLIC_BASE_URL}/mcp`;
const READ = `${SERVICE_NAME}:read`;
const WRITE = `${SERVICE_NAME}:write`;
const DISCOVERY_PATH = '/.well-known/oauth-protected-resource/mcp';

const ITEM = 'id title kind status';
const DOCUMENTS = {
  'add-item-v1': `mutation AddItem($title: String!, $kind: ItemKind!) {
    addItem(title: $title, kind: $kind) { item { ${ITEM} } errors { __typename ... on Error { message } ... on TitleTaken { item { ${ITEM} } } } }
  }`,
  'items-v1': `query Items($statuses: [ItemStatus!], $first: Int, $after: Cursor) {
    items(statuses: $statuses, first: $first, after: $after) { items { ${ITEM} } next }
  }`,
  'remove-item-v1': `mutation RemoveItem($id: ID!) { removeItem(id: $id) { id errors { __typename ... on Error { message } } } }`,
  'mark-searching-v1': `mutation MarkSearching($id: ID!) { markItemSearching(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
  'mark-obtaining-v1': `mutation MarkObtaining($id: ID!) { markItemObtaining(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
  'mark-obtained-v1': `mutation MarkObtained($id: ID!) { markItemObtained(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
};

interface TokenRequest {
  tenants: Record<string, string[]>;
  defaultTenant?: string;
  scopes?: string[];
  audience?: string;
  expiresIn?: number;
  userId?: string;
}

/** A token from the issuer for this service's audience, with both scopes unless told otherwise. */
function tokens(issuer: Pick<LocalIssuer, 'issueToken'>) {
  return (request: TokenRequest) =>
    issuer.issueToken({
      audience: request.audience ?? AUDIENCE,
      userId: request.userId ?? newWireId(),
      tenants: request.tenants,
      scopes: request.scopes ?? [READ, WRITE],
      ...(request.defaultTenant ? { defaultTenant: request.defaultTenant } : {}),
      ...(request.expiresIn !== undefined ? { expiresIn: request.expiresIn } : {}),
    });
}

/** Settings in test mode, which lets the token check list the local issuer (plain http on loopback). */
function settingsFor(db: TestDatabase, issuer: LocalIssuer, overrides: Partial<ServiceSettings> = {}): ServiceSettings {
  return {
    serviceName: SERVICE_NAME,
    mode: 'test',
    schemaFiles: SCHEMA_FILES,
    handlers,
    database: { url: db.url(ROLES.service), max: 8 },
    tokenCheck: { trustedIssuers: [issuer.trustedIssuer] },
    publicBaseUrl: PUBLIC_BASE_URL,
    graphql: { registeredDocuments: DOCUMENTS },
    logger: memoryLogger(),
    ...overrides,
  };
}

/** The same settings with no mode at all, so production, and the issuers behind https names. */
function productionSettingsFor(db: TestDatabase, trusted: readonly HttpsIssuer[], all: readonly HttpsIssuer[], overrides: Partial<ServiceSettings> = {}): ServiceSettings {
  const { mode: _mode, ...settings } = settingsFor(db, trusted[0]!.local, overrides);
  return { ...settings, tokenCheck: { trustedIssuers: trusted.map((i) => i.trustedIssuer), fetch: keysFetch(all) } };
}

async function serviceConnections(superuser: Sql, db: TestDatabase): Promise<number> {
  const [row] = await superuser`select count(*)::int n from pg_stat_activity where datname = ${db.name} and usename = ${ROLES.service}`;
  return row?.n ?? 0;
}

async function waitFor(check: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe('media-wishlist-service over HTTP, in production mode (the default)', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let issuer: HttpsIssuer;
  let untrusted: HttpsIssuer;
  let server: http.Server;
  let http_: Listening;
  let token: ReturnType<typeof tokens>;
  const logger = memoryLogger();
  const householdA = newWireId();
  const householdB = newWireId();
  const tokenFor: Record<string, string> = {};

  const call = (who: string | undefined, id: keyof typeof DOCUMENTS, variables?: Record<string, unknown>, headers: Record<string, string> = {}) =>
    post(http_.url, who === undefined ? undefined : (tokenFor[who] ?? who), byId(id, variables), headers);
  const add = (who: string, title: string, kind = 'MOVIE') => call(who, 'add-item-v1', { title, kind });
  const rows = (title: string) => superuser`select tenant_id, id, title, kind, status from item where title = ${title} order by tenant_id`;
  const status = async (wireId: string) => (await superuser`select status from item where id = ${decodeId(wireId)!}`)[0]?.status;

  before(async () => {
    db = await createTestDatabase('host_wishlist');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = httpsIssuer(await startLocalIssuer({ mode: 'test' }), 'issuer.example.test');
    untrusted = httpsIssuer(await startLocalIssuer({ mode: 'test' }), 'untrusted.example.test');
    token = tokens(issuer);
    tokenFor['chat-a'] = await token({ tenants: { [householdA]: ['CHAT'] } });
    tokenFor['chat-b'] = await token({ tenants: { [householdB]: ['CHAT'] } });
    tokenFor['script-a'] = await token({ tenants: { [householdA]: ['SCRIPT'] } });
    tokenFor['script-b'] = await token({ tenants: { [householdB]: ['SCRIPT'] } });
    tokenFor['chat-a-read-only'] = await token({ tenants: { [householdA]: ['CHAT'] }, scopes: [READ] });
    tokenFor['chat-a-write-only'] = await token({ tenants: { [householdA]: ['CHAT'] }, scopes: [WRITE] });
    tokenFor['chat-a-other-service'] = await token({ tenants: { [householdA]: ['CHAT'] }, scopes: ['other-service:read', 'other-service:write'] });
    tokenFor['chat-a-undeclared-role'] = await token({ tenants: { [householdA]: ['ADMIN', 'chat'] } });
    tokenFor['chat-both'] = await token({ tenants: { [householdA]: ['CHAT'], [householdB]: ['CHAT', 'SCRIPT'] } });
    tokenFor['chat-both-default-b'] = await token({ tenants: { [householdA]: ['CHAT'], [householdB]: ['CHAT'] }, defaultTenant: householdB });
    tokenFor['expired'] = await token({ tenants: { [householdA]: ['CHAT'] }, expiresIn: -60 });
    tokenFor['wrong-audience'] = await token({ tenants: { [householdA]: ['CHAT'] }, audience: 'https://other.example.test' });
    // The public address itself is not the audience: the MCP endpoint's address is.
    tokenFor['origin-audience'] = await token({ tenants: { [householdA]: ['CHAT'] }, audience: PUBLIC_BASE_URL });
    tokenFor['untrusted-issuer'] = await tokens(untrusted)({ tenants: { [householdA]: ['CHAT'] } });
    tokenFor['no-tenant'] = await token({ tenants: {} });
    server = await createService(productionSettingsFor(db, [issuer], [issuer, untrusted], { logger }));
    http_ = await listen(server);
  });
  after(async () => {
    await http_.close();
    await issuer.local.close();
    await untrusted.local.close();
    await db.drop();
  });

  it('adds an item for a chat caller: new, with a wire-form ID, in the household the token names', async () => {
    const { status: code, body } = await add('chat-a', 'Dune (2021)');
    assert.equal(code, 200);
    assert.equal(body.errors, undefined);
    const { item, errors } = body.data.addItem;
    assert.deepEqual(errors, []);
    assert.deepEqual({ ...item, id: undefined }, { id: undefined, title: 'Dune (2021)', kind: 'MOVIE', status: 'NEW' });
    assert.match(item.id, /^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    const [row] = await rows('Dune (2021)');
    assert.equal(row?.id, decodeId(item.id));
    assert.equal(row?.tenant_id, decodeId(householdA));
  });

  it('reports the existing item, with its status, when the title is taken, and changes nothing', async () => {
    const first = (await add('chat-a', 'Shogun (2024) S01', 'SHOW')).body.data.addItem.item;
    await call('script-a', 'mark-searching-v1', { id: first.id });
    const { body } = await add('chat-a', 'Shogun (2024) S01', 'GAME');
    assert.equal(body.data.addItem.item, null);
    assert.deepEqual(body.data.addItem.errors, [
      {
        __typename: 'TitleTaken',
        message: 'An item with exactly this title is already on the list.',
        item: { id: first.id, title: 'Shogun (2024) S01', kind: 'SHOW', status: 'SEARCHING' },
      },
    ]);
    assert.equal((await rows('Shogun (2024) S01')).length, 1);
  });

  it('moves an item through its statuses, refuses each change once it is obtained, and removes it', async () => {
    const { id } = (await add('chat-a', 'Hades II', 'GAME')).body.data.addItem.item;
    const mark = async (doc: 'mark-searching-v1' | 'mark-obtaining-v1' | 'mark-obtained-v1') => {
      const { body } = await call('script-a', doc, { id });
      return Object.values(body.data)[0] as { item: { status: string } | null; errors: { __typename: string }[] };
    };
    assert.equal((await mark('mark-searching-v1')).item?.status, 'SEARCHING');
    assert.equal((await mark('mark-searching-v1')).item?.status, 'SEARCHING', 'marking searching again is allowed');
    assert.equal((await mark('mark-obtaining-v1')).item?.status, 'OBTAINING');
    assert.equal((await mark('mark-searching-v1')).item?.status, 'SEARCHING', 'back to searching from obtaining');
    assert.equal((await mark('mark-obtained-v1')).item?.status, 'OBTAINED');
    assert.deepEqual((await mark('mark-searching-v1')).errors.map((e) => e.__typename), ['SearchingAfterObtained']);
    assert.deepEqual((await mark('mark-obtaining-v1')).errors.map((e) => e.__typename), ['ObtainingAfterObtained']);
    assert.deepEqual((await mark('mark-obtained-v1')).errors.map((e) => e.__typename), ['AlreadyObtained']);
    assert.equal(await status(id), 'obtained');
    const removed = (await call('chat-a', 'remove-item-v1', { id })).body.data.removeItem;
    assert.deepEqual(removed, { id, errors: [] });
    assert.equal(await status(id), undefined);
    const again = (await call('chat-a', 'remove-item-v1', { id })).body.data.removeItem;
    assert.deepEqual(again, { id: null, errors: [{ __typename: 'NotFound', message: 'No item has this ID.' }] });
    assert.deepEqual((await add('chat-a', 'Hades II', 'GAME')).body.data.addItem.errors, [], 'the title is free again');
  });

  it('lists items by status, in pages', async () => {
    const household = newWireId();
    const chat = await token({ tenants: { [household]: ['CHAT', 'SCRIPT'] } });
    const ids: string[] = [];
    for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) ids.push((await post(http_.url, chat, byId('add-item-v1', { title, kind: 'MOVIE' }))).body.data.addItem.item.id);
    await post(http_.url, chat, byId('mark-searching-v1', { id: ids[1] }));
    await post(http_.url, chat, byId('mark-obtained-v1', { id: ids[3] }));
    const list = async (variables: Record<string, unknown>) => (await post(http_.url, chat, byId('items-v1', variables))).body.data.items;
    assert.deepEqual((await list({})).items.map((i: { title: string }) => i.title), ['One', 'Two', 'Three', 'Four', 'Five']);
    assert.deepEqual((await list({ statuses: ['NEW'] })).items.map((i: { title: string }) => i.title), ['One', 'Three', 'Five']);
    assert.deepEqual((await list({ statuses: ['SEARCHING', 'OBTAINED'] })).items.map((i: { title: string }) => i.title), ['Two', 'Four']);
    assert.deepEqual((await list({ statuses: [] })).items, []);
    const first = await list({ first: 2 });
    assert.deepEqual(first.items.map((i: { title: string }) => i.title), ['One', 'Two']);
    const second = await list({ first: 2, after: first.next });
    assert.deepEqual(second.items.map((i: { title: string }) => i.title), ['Three', 'Four']);
    const last = await list({ first: 2, after: second.next });
    assert.deepEqual(last.items.map((i: { title: string }) => i.title), ['Five']);
    assert.equal(last.next, null);
  });

  it("keeps households apart: B can't see or change A's item through any of the six operations", async () => {
    const itemA = (await add('chat-a', 'Only in A')).body.data.addItem.item;
    // items
    const listedByB = (await call('chat-b', 'items-v1')).body.data.items.items;
    assert.ok(!listedByB.some((i: { id: string }) => i.id === itemA.id));
    assert.ok(!(await call('script-b', 'items-v1')).body.data.items.items.some((i: { title: string }) => i.title === 'Only in A'));
    // removeItem and the three marks: not found, and nothing changes
    assert.deepEqual((await call('chat-b', 'remove-item-v1', { id: itemA.id })).body.data.removeItem.errors.map((e: { __typename: string }) => e.__typename), ['NotFound']);
    for (const doc of ['mark-searching-v1', 'mark-obtaining-v1', 'mark-obtained-v1'] as const) {
      const payload = Object.values((await call('script-b', doc, { id: itemA.id })).body.data)[0] as { item: unknown; errors: { __typename: string }[] };
      assert.equal(payload.item, null, doc);
      assert.deepEqual(payload.errors.map((e) => e.__typename), ['NotFound'], doc);
    }
    assert.equal(await status(itemA.id), 'new');
    // addItem: the same title is a new item in B, not A's
    const itemB = (await add('chat-b', 'Only in A', 'GAME')).body.data.addItem;
    assert.deepEqual(itemB.errors, []);
    assert.notEqual(itemB.item.id, itemA.id);
    assert.equal((await add('chat-b', 'Only in A')).body.data.addItem.errors[0].item.id, itemB.item.id, 'B is told about its own item, never A’s');
    // and the other way round
    assert.deepEqual((await call('chat-a', 'remove-item-v1', { id: itemB.item.id })).body.data.removeItem.errors.map((e: { __typename: string }) => e.__typename), ['NotFound']);
    const stored = await rows('Only in A');
    assert.deepEqual(stored.map((r) => r.tenant_id).sort(), [decodeId(householdA), decodeId(householdB)].sort());
  });

  it('runs in the tenant the Tenant-Id header names, when the token lists it (uppercase accepted)', async () => {
    const item = (await post(http_.url, tokenFor['chat-both'], byId('add-item-v1', { title: 'Picked B', kind: 'MOVIE' }), { 'Tenant-Id': householdB })).body.data.addItem.item;
    assert.equal((await rows('Picked B'))[0]?.tenant_id, decodeId(householdB));
    const upper = await post(http_.url, tokenFor['chat-both'], byId('items-v1'), { 'Tenant-Id': householdB.toUpperCase() });
    assert.ok(upper.body.data.items.items.some((i: { id: string }) => i.id === item.id));
    const inA = await post(http_.url, tokenFor['chat-both'], byId('items-v1'), { 'Tenant-Id': householdA });
    assert.ok(!inA.body.data.items.items.some((i: { id: string }) => i.id === item.id));
  });

  it('uses the roles the token gives in the tenant named, not in another', async () => {
    const titled = await post(http_.url, tokenFor['chat-both'], byId('add-item-v1', { title: 'Role per tenant', kind: 'MOVIE' }), { 'Tenant-Id': householdA });
    const id = titled.body.data.addItem.item.id;
    const inA = await post(http_.url, tokenFor['chat-both'], byId('mark-searching-v1', { id }), { 'Tenant-Id': householdA });
    assert.equal(inA.body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED', 'SCRIPT is only in B');
    assert.equal(await status(id), 'new');
  });

  it('refuses a tenant the token does not list: 403, and nothing runs', async () => {
    const elsewhere = newWireId();
    const { status: code, headers, body } = await call('chat-a', 'add-item-v1', { title: 'Not my tenant', kind: 'MOVIE' }, { 'Tenant-Id': elsewhere });
    assert.equal(code, 403);
    assert.equal(headers.get('connection'), 'close');
    assert.equal(body.errors[0].extensions.code, 'PERMISSION_DENIED');
    assert.equal((await rows('Not my tenant')).length, 0);
  });

  it('refuses a caller in several tenants with no default and none named as bad input; a default is used', async () => {
    const { status: code, body } = await call('chat-both', 'add-item-v1', { title: 'Which tenant', kind: 'MOVIE' });
    assert.equal(code, 400);
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.equal((await rows('Which tenant')).length, 0);
    const malformed = await call('chat-a', 'items-v1', undefined, { 'Tenant-Id': 'not-an-id' });
    assert.equal(malformed.status, 400);
    await call('chat-both-default-b', 'add-item-v1', { title: 'Default tenant', kind: 'MOVIE' });
    assert.equal((await rows('Default tenant'))[0]?.tenant_id, decodeId(householdB));
  });

  it('takes the tenant only from Tenant-Id: X-Tenant-Id names nothing', async () => {
    const ignored = await call('chat-both', 'add-item-v1', { title: 'Old header', kind: 'MOVIE' }, { 'X-Tenant-Id': householdB });
    assert.equal(ignored.status, 400, 'still no tenant named, so bad input');
    assert.equal((await rows('Old header')).length, 0);
    const defaulted = await call('chat-both-default-b', 'add-item-v1', { title: 'Old header ignored', kind: 'MOVIE' }, { 'X-Tenant-Id': householdA });
    assert.equal(defaulted.status, 200);
    assert.equal((await rows('Old header ignored'))[0]?.tenant_id, decodeId(householdB), 'the default, not the old header');
  });

  it('refuses a token that lists no tenant as not allowed, on GraphQL and on any other path alike', async () => {
    const graphql = await call('no-tenant', 'items-v1');
    assert.equal(graphql.status, 403);
    assert.equal(graphql.body.errors[0].extensions.code, 'PERMISSION_DENIED');
    const elsewhere = await fetch(`${http_.url}/nowhere`, { headers: { authorization: `Bearer ${tokenFor['no-tenant']}` } });
    assert.equal(elsewhere.status, 403);
    await elsewhere.arrayBuffer();
  });

  it('refuses a role the operation does not allow as not allowed, and nothing changes', async () => {
    const scripted = await add('script-a', 'Refused title');
    assert.equal(scripted.status, 200);
    assert.equal(scripted.body.data, null);
    assert.equal(scripted.body.errors[0].extensions.code, 'PERMISSION_DENIED');
    assert.equal((await rows('Refused title')).length, 0);
    const { id } = (await add('chat-a', 'Chat cannot mark')).body.data.addItem.item;
    for (const doc of ['mark-searching-v1', 'mark-obtaining-v1', 'mark-obtained-v1'] as const) {
      assert.equal((await call('chat-a', doc, { id })).body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED', doc);
    }
    assert.equal((await call('script-a', 'remove-item-v1', { id })).body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED');
    assert.equal(await status(id), 'new');
    // Roles the schema doesn't declare (or in another case) count for nothing.
    assert.equal((await add('chat-a-undeclared-role', 'Undeclared role')).body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED');
  });

  it('refuses a call without the scope its kind needs, whatever the roles', async () => {
    for (const who of ['chat-a-read-only', 'chat-a-other-service']) {
      assert.equal((await add(who, 'No write scope')).body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED', who);
    }
    assert.equal((await rows('No write scope')).length, 0);
    assert.ok((await call('chat-a-read-only', 'items-v1')).body.data.items, 'read scope is enough for a query');
    assert.equal((await call('chat-a-write-only', 'items-v1')).body.errors?.[0]?.extensions?.code, 'PERMISSION_DENIED', 'write does not imply read');
  });

  it('refuses a missing, expired, wrong-audience or untrusted token with 401, and nothing runs', async () => {
    for (const who of [undefined, 'not-a-token', 'expired', 'wrong-audience', 'origin-audience', 'untrusted-issuer']) {
      const { status: code, headers, body } = await add(who as string, `Refused ${who}`);
      assert.equal(code, 401, who);
      assert.equal(headers.get('www-authenticate'), 'Bearer', who);
      assert.equal(headers.get('connection'), 'close', who);
      assert.equal(body.errors[0].extensions.code, 'UNAUTHENTICATED', who);
      assert.doesNotMatch(JSON.stringify(body), /eyJ/, 'no token content in the answer');
      assert.equal((await rows(`Refused ${who}`)).length, 0, who);
    }
    const cookieOnly = await post(http_.url, undefined, byId('items-v1'), { cookie: `token=${tokenFor['chat-a']}` });
    assert.equal(cookieOnly.status, 401);
    assert.equal(untrusted.local.keyFetches, 0, "the untrusted issuer's keys were never fetched");
  });

  it('never runs a write pipelined in the same packet behind a refused request', async () => {
    const write = JSON.stringify(byId('add-item-v1', { title: 'Pipelined behind a refusal', kind: 'MOVIE' }));
    const refused = requestHead({ 'Content-Length': '2' }) + '{}';
    const behind = requestHead({ Authorization: `Bearer ${tokenFor['chat-a']}`, 'Content-Length': String(Buffer.byteLength(write)) }) + write;
    const result = await exchange(http_.port, [refused + behind], { halfOpen: false, waitMs: 2500 });
    assert.deepEqual(result.statuses, [401]);
    assert.equal((await rows('Pipelined behind a refusal')).length, 0);
  });

  it('gets its 401 to a token-less client that sends its whole body at once', async () => {
    const size = 4 * 1024 * 1024;
    const statuses: string[] = [];
    for (let i = 0; i < 20; i++) {
      const result = await exchange(http_.port, [requestHead({ 'Content-Length': String(size) }), Buffer.alloc(size, 'a')], { halfOpen: false });
      statuses.push(result.statuses.join(','));
    }
    assert.deepEqual(statuses, Array(20).fill('401'));
  });

  it('refuses each bad token before reading any of the body (raw socket, body held back)', async () => {
    for (const who of ['none', 'expired', 'wrong-audience', 'untrusted-issuer']) {
      const head = requestHead({ ...(who === 'none' ? {} : { Authorization: `Bearer ${tokenFor[who]}` }), 'Content-Length': '2000000' });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, head, { body: Buffer.alloc(2_000_000, 'a'), bodyDelayMs: 1500, waitMs: 3000 });
      assert.equal(result.status, 401, who);
      assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000, `${who}: answered after ${result.firstByteMs} ms`);
      assert.ok(result.closedMs !== null && result.closedMs < 1400, `${who}: the server closed without waiting for the body`);
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head), `${who}: the server read the headers and nothing more`);
    }
  });

  it('refuses a tokenless chunked body before reading any of it', async () => {
    const head = requestHead({ 'Transfer-Encoding': 'chunked' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: chunk('hello', false), bodyDelayMs: 1500, waitMs: 3000 });
    assert.equal(result.status, 401);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('sends no 100 Continue to a tokenless request that expects one: 401 instead', async () => {
    const head = requestHead({ 'Content-Length': '500000', Expect: '100-continue' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(500_000, 'a'), bodyOnContinue: true, waitMs: 2500 });
    assert.equal(result.status, 401);
    assert.doesNotMatch(result.raw, /100 Continue/);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('sends 100 Continue to a request with a valid token once its surface has checked the token, and runs it', async () => {
    const body = JSON.stringify(byId('add-item-v1', { title: 'Expect continue', kind: 'MOVIE' }));
    const head = requestHead({ Authorization: `Bearer ${tokenFor['chat-a']}`, 'Content-Length': String(Buffer.byteLength(body)), Expect: '100-continue', Connection: 'close' });
    const result = await rawRequest(http_.port, head, { body, bodyOnContinue: true, waitMs: 4000 });
    assert.equal(result.status, 100);
    assert.match(result.raw, /\r\n\r\nHTTP\/1\.1 200 /);
    assert.equal((await rows('Expect continue')).length, 1);
  });

  it('runs only registered documents: a document sent as text, introspection and unknown IDs are refused', async () => {
    const text = await post(http_.url, tokenFor['chat-a'], { query: DOCUMENTS['items-v1'] });
    assert.equal(text.status, 400);
    assert.equal(text.body.errors[0].extensions.code, 'BAD_USER_INPUT');
    const introspection = await post(http_.url, tokenFor['chat-a'], { query: '{ __schema { types { name } } }' });
    assert.equal(introspection.status, 400);
    assert.equal(JSON.stringify(introspection.body).includes('"types"'), false);
    const unknown = await call('chat-a', 'nope-v1' as keyof typeof DOCUMENTS);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.errors[0].extensions.code, 'NOT_FOUND');
  });

  it('refuses a body over 1 MiB with 413: by stated length before reading it, and chunked as it crosses', async () => {
    const head = requestHead({ Authorization: `Bearer ${tokenFor['chat-a']}`, 'Content-Length': String(1024 * 1024 + 1) });
    const before = http_.sockets.length;
    const stated = await rawRequest(http_.port, head, { body: Buffer.alloc(1024 * 1024 + 1, 'a'), bodyDelayMs: 1500, waitMs: 3000 });
    assert.equal(stated.status, 413);
    assert.match(stated.head, /connection: close/i);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));

    const huge = JSON.stringify(byId('add-item-v1', { title: `Huge ${'x'.repeat(1024 * 1024)}`, kind: 'MOVIE' }));
    const chunked = await rawRequest(http_.port, requestHead({ Authorization: `Bearer ${tokenFor['chat-a']}`, 'Transfer-Encoding': 'chunked' }), { body: chunk(huge), waitMs: 3000 });
    assert.equal(chunked.status, 413);
    assert.equal((await superuser`select count(*)::int n from item where title like 'Huge %'`)[0]?.n, 0);
  });

  it('serves the login discovery document without a token: the MCP endpoint and the trusted issuers', async () => {
    const response = await fetch(`${http_.url}${DISCOVERY_PATH}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await response.json(), {
      resource: `${PUBLIC_BASE_URL}/mcp`,
      authorization_servers: [issuer.issuer],
      scopes_supported: [READ, WRITE],
      bearer_methods_supported: ['header'],
    });
  });

  const elsewhere = ['/', '/mcp', '/connect', '/rest', '/jsonrpc', '/health', '/graphql/', '/GRAPHQL', '/.well-known/oauth-protected-resource', '/.well-known/openid-configuration'];

  it('serves nothing else without a token: every other request is refused as unauthenticated, whatever it names', async () => {
    assert.equal((await post(http_.url, undefined, byId('items-v1'))).status, 401);
    for (const target of elsewhere) {
      for (const method of ['GET', 'POST', 'OPTIONS']) {
        const response = await fetch(`${http_.url}${target}`, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
        await response.arrayBuffer();
        assert.equal(response.status, 401, `${method} ${target}`);
        assert.equal(response.headers.get('www-authenticate'), 'Bearer', `${method} ${target}`);
        assert.equal(response.headers.get('connection'), 'close', `${method} ${target}`);
      }
    }
  });

  it('serves no GraphQL explorer page or CORS preflight answer without a token', async () => {
    const explorer = await fetch(`${http_.url}/graphql`, { headers: { accept: 'text/html' } });
    assert.equal(explorer.status, 401);
    assert.doesNotMatch(await explorer.text(), /<html/i);
    const preflight = await fetch(`${http_.url}/graphql`, { method: 'OPTIONS', headers: { origin: 'https://elsewhere.example', 'access-control-request-method': 'POST' } });
    await preflight.arrayBuffer();
    assert.equal(preflight.status, 401);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  });

  it('answers 404 for paths no surface serves when the token is valid', async () => {
    for (const target of elsewhere) {
      const response = await fetch(`${http_.url}${target}`, { method: 'POST', headers: { authorization: `Bearer ${tokenFor['chat-a']}` }, body: '{}' });
      await response.arrayBuffer();
      assert.equal(response.status, 404, target);
      assert.equal(response.headers.get('connection'), 'close', target);
    }
  });

  it('answers malformed requests with a bare status and nothing internal', async () => {
    const garbage = await rawRequest(http_.port, 'NOT AN HTTP REQUEST\r\n\r\n', { waitMs: 1500 });
    assert.equal(garbage.status, 400);
    assert.equal(garbage.text, '');
    const badHeader = await rawRequest(http_.port, 'POST /graphql HTTP/1.1\r\nHost: x\r\nX-Bad\x01: y\r\n\r\n', { waitMs: 1500 });
    assert.equal(badHeader.status, 400);
    assert.equal(badHeader.text, '');
    const tooLarge = await rawRequest(http_.port, `GET /graphql HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`, { waitMs: 1500 });
    assert.equal(tooLarge.status, 431);
    assert.equal(tooLarge.text, '');
    const bothLengths = await rawRequest(http_.port, 'POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n', { waitMs: 1500 });
    assert.equal(bothLengths.status, 400, 'request smuggling shape refused');
    assert.ok(logger.entries.some((e) => e.message === 'refused a malformed request'));
  });

  it('writes no log line when a refused client closes its side partway through its body', async () => {
    const before = logger.entries.length;
    const statuses = await new Promise<string>((resolve) => {
      const socket = net.connect({ port: http_.port, host: '127.0.0.1', allowHalfOpen: true });
      let raw = '';
      socket.on('error', () => {});
      socket.on('data', (data) => {
        raw += data.toString('latin1');
        // The 401 is in: send part of the body the head announced, then close this side.
        if (raw.includes('\r\n\r\n') && socket.writable) socket.end('{"half":');
      });
      socket.on('close', () => resolve(raw.split('\r\n')[0] ?? ''));
      socket.on('connect', () => socket.write(requestHead({ 'Content-Length': '1000' })));
      setTimeout(() => socket.destroy(), 3000);
    });
    assert.match(statuses, /^HTTP\/1\.1 401 /);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(logger.entries.slice(before), []);
  });

  it('keeps 100 concurrent callers in 100 households apart', async () => {
    const households = Array.from({ length: 100 }, () => newWireId());
    const callerTokens = await Promise.all(households.map((h) => token({ tenants: { [h]: ['CHAT'] } })));
    const added = await Promise.all(callerTokens.map((t, i) => post(http_.url, t, byId('add-item-v1', { title: 'Concurrent', kind: i % 2 ? 'MOVIE' : 'GAME' }))));
    assert.ok(added.every((r) => r.status === 200 && r.body.data?.addItem?.errors?.length === 0), JSON.stringify(added.find((r) => r.status !== 200)?.body));
    const listed = await Promise.all(callerTokens.map((t) => post(http_.url, t, byId('items-v1'))));
    listed.forEach((r, i) => {
      assert.deepEqual(r.body.data.items.items.map((item: { id: string }) => item.id), [added[i]!.body.data.addItem.item.id], `household ${i} sees only its own item`);
    });
    const stored = await rows('Concurrent');
    assert.deepEqual(stored.map((r) => r.tenant_id).sort(), households.map((h) => decodeId(h)).sort());
  });

  it('gives up on a request after 30 seconds', () => {
    assert.equal(server.requestTimeout, 30_000);
  });

  it('sets the server limits Node leaves open or lets a flag change', () => {
    assert.equal(server.headersTimeout, 10_000);
    assert.equal(server.keepAliveTimeout, 5_000);
    assert.equal((server as http.Server & { maxHeaderSize?: number }).maxHeaderSize, 16 * 1024);
    assert.equal(server.maxRequestsPerSocket, 0, 'unlimited: a connection without a valid token ends at its first refusal');
    assert.equal(server.maxConnections, undefined);
    assert.deepEqual(
      { requestTimeout: SERVER_OPTIONS.requestTimeout, connectionsCheckingInterval: SERVER_OPTIONS.connectionsCheckingInterval, insecureHTTPParser: SERVER_OPTIONS.insecureHTTPParser },
      { requestTimeout: 30_000, connectionsCheckingInterval: 1_000, insecureHTTPParser: false },
    );
  });
});

describe('media-wishlist-service in development mode', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let http_: Listening;
  before(async () => {
    db = await createTestDatabase('host_development');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    http_ = await listen(await createService(settingsFor(db, issuer, { mode: 'development' })));
  });
  after(async () => {
    await http_.close();
    await issuer.close();
    await db.drop();
  });

  it('runs any document, still only with a valid token', async () => {
    const chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
    const { status, body } = await post(http_.url, chat, { query: 'mutation { addItem(title: "Ad hoc", kind: SHOW) { item { title status } errors { __typename } } }' });
    assert.equal(status, 200);
    assert.deepEqual(body.data.addItem, { item: { title: 'Ad hoc', status: 'NEW' }, errors: [] });
    assert.equal((await post(http_.url, undefined, { query: '{ items { items { id } } }' })).status, 401);
  });
});

describe('one mode for the whole service', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  before(async () => {
    db = await createTestDatabase('host_modes');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  it('in test mode, lists the local issuer and runs registered documents only', async () => {
    const http_ = await listen(await createService(settingsFor(db, issuer, { mode: 'test', publicBaseUrl: 'http://127.0.0.1:9' })));
    try {
      const chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] }, audience: 'http://127.0.0.1:9/mcp' });
      assert.equal((await post(http_.url, chat, byId('items-v1'))).status, 200);
      const sent = await post(http_.url, chat, { query: DOCUMENTS['items-v1'] });
      assert.equal(sent.status, 400, 'a document sent as text is refused outside development');
    } finally {
      await http_.close();
    }
  });

  it('outside development and test, whatever else it is called, refuses the plain-http local issuer at startup', async () => {
    for (const mode of [undefined, 'production', 'staging', 'Development', 'TEST']) {
      const settings = settingsFor(db, issuer);
      if (mode === undefined) delete settings.mode;
      else settings.mode = mode;
      await assert.rejects(createService(settings), (error: unknown) => error instanceof TypeError && /https/.test(error.message), String(mode));
    }
  });

  it('never takes the mode from NODE_ENV', async () => {
    const saved = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'development';
    try {
      const settings = settingsFor(db, issuer);
      delete settings.mode;
      await assert.rejects(createService(settings), TypeError);
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
  });
});

describe('switching surfaces off', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let chat: string;
  before(async () => {
    db = await createTestDatabase('host_switches');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  it('drops a request whose body stalls after requestTimeoutSeconds, and keeps the default at 30 s', async () => {
    const short = await createService(settingsFor(db, issuer, { requestTimeoutSeconds: 2 }));
    assert.equal(short.requestTimeout, 2000);
    assert.ok(short.headersTimeout <= short.requestTimeout, 'Node needs headersTimeout no longer than requestTimeout');
    assert.ok((short as http.Server & { connectionsCheckingInterval: number }).connectionsCheckingInterval <= 2000);
    const http_ = await listen(short);
    try {
      const head = requestHead({ Authorization: `Bearer ${chat}`, 'Content-Length': '1000' });
      const result = await rawRequest(http_.port, head, { body: '{', waitMs: 6000 });
      assert.ok(result.closedMs !== null && result.closedMs >= 1900 && result.closedMs <= 3500, `dropped after ${result.closedMs} ms`);
    } finally {
      await http_.close();
    }
    const fallback = await createService(settingsFor(db, issuer));
    assert.equal(fallback.requestTimeout, 30_000);
    await new Promise<void>((resolve) => fallback.close(() => resolve()));
  });

  it('exports badInput, so a service needs this package alone', () => {
    assert.equal(typeof badInput, 'function');
    assert.equal(badInput('no').message, 'no');
  });

  it('treats a switched-off GraphQL like an unknown path: 401 without a token, 404 with one', async () => {
    const http_ = await listen(await createService(settingsFor(db, issuer, { surfaces: { graphql: false } })));
    try {
      assert.equal((await post(http_.url, undefined, byId('items-v1'))).status, 401);
      const response = await post(http_.url, chat, byId('items-v1'));
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('connection'), 'close');
      assert.equal((await fetch(`${http_.url}${DISCOVERY_PATH}`)).status, 200, 'MCP is still on, so its discovery document is served');
    } finally {
      await http_.close();
    }
  });

  it('serves no discovery document when MCP is switched off: its path is like any other', async () => {
    const http_ = await listen(await createService(settingsFor(db, issuer, { surfaces: { mcp: false } })));
    try {
      assert.equal((await fetch(`${http_.url}${DISCOVERY_PATH}`)).status, 401);
      assert.equal((await fetch(`${http_.url}${DISCOVERY_PATH}`, { headers: { authorization: `Bearer ${chat}` } })).status, 404);
      assert.equal((await post(http_.url, chat, byId('items-v1'))).status, 200, 'GraphQL is still on');
    } finally {
      await http_.close();
    }
  });

  it('warns at startup about surfaces switched on that are not built yet', async () => {
    const logger = memoryLogger();
    const server = await createService(settingsFor(db, issuer, { logger, surfaces: { rest: false } }));
    server.close();
    assert.ok(logger.entries.some((e) => e.level === 'warn' && e.message.endsWith('not served: connect, mcp, jsonrpc')));
  });
});

describe('unexpected failures over HTTP', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let deadIssuer: LocalIssuer;
  let http_: Listening;
  const logger = memoryLogger();

  before(async () => {
    db = await createTestDatabase('host_failures');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    deadIssuer = await startLocalIssuer({ mode: 'test' });
    const failing: Handler = async ({ tx, args }) => {
      await tx`insert into item (id, title, kind) values (gen_random_uuid(), ${args.title}, 'movie')`;
      await tx`insert into item (id, title, kind) values (gen_random_uuid(), ${args.title}, 'movie')`;
      return { item: null };
    };
    http_ = await listen(
      await createService(
        settingsFor(db, issuer, {
          handlers: { ...handlers, addItem: failing },
          tokenCheck: { trustedIssuers: [issuer.trustedIssuer, deadIssuer.trustedIssuer] },
          logger,
        }),
      ),
    );
  });
  after(async () => {
    await http_.close();
    await issuer.close();
    await db.drop();
  });

  it('masks a database error, keeps none of its writes, and logs the cause', async () => {
    const chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
    const { status, body } = await post(http_.url, chat, byId('add-item-v1', { title: 'Twice', kind: 'MOVIE' }));
    assert.equal(status, 200);
    assert.deepEqual(body, {
      data: null,
      errors: [{ message: 'Unexpected error.', locations: [{ line: 2, column: 5 }], path: ['addItem'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
    });
    assert.doesNotMatch(JSON.stringify(body), /item_title_key|23505|duplicate|insert|Twice|stack/);
    const superuser = db.connect(ROLES.superuser);
    assert.equal((await superuser`select count(*)::int n from item`)[0]?.n, 0);
    const entry = logger.entries.find((e) => e.message === 'addItem failed');
    assert.equal((entry?.details?.['error'] as Record<string, unknown>)?.['constraint_name'], 'item_title_key');
  });

  it("masks a failure of the token check itself (an issuer's keys can't be fetched) as a 500, and logs it once, at warn, without a stack", async () => {
    const chat = await tokens(deadIssuer)({ tenants: { [newWireId()]: ['CHAT'] } });
    await deadIssuer.close();
    const before = logger.entries.length;
    for (let i = 0; i < 3; i++) {
      const { status, headers, body } = await post(http_.url, chat, byId('items-v1'));
      assert.equal(status, 500);
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
      assert.doesNotMatch(JSON.stringify(body), /127\.0\.0\.1|jwks|fetch/i);
    }
    const lines = logger.entries.slice(before);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]!.level, 'warn');
    assert.equal((lines[0]!.details?.['error'] as { name?: string }).name, 'IssuerKeysUnavailableError');
    assert.doesNotMatch(JSON.stringify(lines[0]!.details), /stack|\bat \S+ \(/);
  });
});

describe('createService refuses to start, and nothing listens', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let issuer: LocalIssuer;
  const tmp = path.join(PACKAGE_ROOT, '.tmp', `schemas-${process.pid}`);
  before(async () => {
    db = await createTestDatabase('host_refusals');
    await db.migrate(itemTableSql(ROLES.service));
    superuser = db.connect(ROLES.superuser);
    issuer = await startLocalIssuer({ mode: 'test' });
    await mkdir(tmp, { recursive: true });
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  const allOff = { graphql: false, connect: false, mcp: false, rest: false, jsonrpc: false };

  it('naming every mismatch between operations and handlers, whichever surfaces are off', async () => {
    const { removeItem: _r, items: _i, ...rest } = handlers;
    for (const surfaces of [{}, allOff]) {
      await assert.rejects(createService(settingsFor(db, issuer, { surfaces, handlers: { ...rest, renameItem: async () => null } })), (error: unknown) => {
        assert.ok(error instanceof ServiceDefinitionError);
        assert.match(error.message, /operations with no handler: items, removeItem/);
        assert.match(error.message, /handlers with no operation in the schema: renameItem/);
        return true;
      });
    }
    assert.ok(await waitFor(async () => (await serviceConnections(superuser, db)) === 0), 'the pool was ended');
  });

  it('when an operation has a reserved argument name, whichever surfaces are off', async () => {
    const schema = (await readFile(SCHEMA_FILES[0]!, 'utf8')).replace('removeItem(id: ID!)', 'removeItem(id: ID!, tenant: ID)');
    assert.match(schema, /tenant: ID/);
    const file = path.join(tmp, 'schema.graphql');
    await writeFile(file, schema);
    for (const surfaces of [{}, allOff]) {
      await assert.rejects(createService(settingsFor(db, issuer, { surfaces, schemaFiles: [file, SCHEMA_FILES[1]!] })), (error: unknown) => {
        assert.ok(error instanceof ServiceDefinitionError);
        assert.match(error.message, /removeItem/);
        assert.match(error.message, /tenant/);
        return true;
      });
    }
  });

  it('when a tenant table is not walled off', async () => {
    await db.migrate('ALTER TABLE item NO FORCE ROW LEVEL SECURITY');
    try {
      await assert.rejects(
        createService(settingsFor(db, issuer)),
        (error: unknown) => error instanceof TenantWallError && error.message.includes('item: row-level security is not forced'),
      );
    } finally {
      await db.migrate('ALTER TABLE item FORCE ROW LEVEL SECURITY');
    }
  });

  it('when the login could see past the wall: the table owner, or a superuser', async () => {
    for (const role of [ROLES.owner, ROLES.superuser]) {
      await assert.rejects(
        createService(settingsFor(db, issuer, { database: db.url(role) })),
        (error: unknown) => error instanceof TenantWallError,
        role,
      );
    }
  });

  it('when the settings cannot be served, before connecting to the database', async () => {
    const bad = settingsFor(db, issuer, { publicBaseUrl: 'http://wishlist.example.test', surfaces: { soap: true } as never });
    (bad as unknown as Record<string, unknown>)['authenticate'] = async () => ({ ok: true });
    await assert.rejects(createService(bad), (error: unknown) => {
      assert.ok(error instanceof ServiceSettingsError);
      assert.equal(error.problems.length, 3);
      return true;
    });
    await assert.rejects(createService(settingsFor(db, issuer, { tokenCheck: { trustedIssuers: [] } })), TypeError);
    await assert.rejects(
      createService(settingsFor(db, issuer, { tokenCheck: { trustedIssuers: [issuer.trustedIssuer], audience: AUDIENCE } as never, graphql: { mode: 'development' } as never })),
      (error: unknown) => error instanceof ServiceSettingsError && error.problems.length === 2,
    );
    await assert.rejects(
      createService(settingsFor(db, issuer, { graphql: { registeredDocuments: { broken: '{ nope }' } } })),
      (error: unknown) => error instanceof TypeError && /GraphQL surface can't start/.test(error.message),
    );
    assert.ok(await waitFor(async () => (await serviceConnections(superuser, db)) === 0), 'no pool left open');
  });
});

describe('closing the server', () => {
  it('ends the database pool', async () => {
    const db = await createTestDatabase('host_close');
    await db.migrate(itemTableSql(ROLES.service));
    const superuser = db.connect(ROLES.superuser);
    const issuer = await startLocalIssuer({ mode: 'test' });
    try {
      const http_ = await listen(await createService(settingsFor(db, issuer)));
      const chat = await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } });
      assert.equal((await post(http_.url, chat, byId('items-v1'))).status, 200);
      assert.ok((await serviceConnections(superuser, db)) > 0);
      await http_.close();
      assert.ok(await waitFor(async () => (await serviceConnections(superuser, db)) === 0), 'the pool was ended');
    } finally {
      await issuer.close();
      await db.drop();
    }
  });
});
