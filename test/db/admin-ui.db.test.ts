// The admin UI of a whole service: who is given what, the documents its page
// runs, switching it off, and what stops a service that has it on.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readPageFiles } from 'graphql-admin-ui';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { byId, post, rawRequest } from '../support/http.ts';
import { http2Call, http2Session, json, portOf } from '../support/http2.ts';
import { httpsIssuer, standInKeysFetch } from '../support/https-issuer.ts';
import { newWireId } from '../support/ids.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { AUDIENCE, CLIENT_ID, DOCUMENTS, READ, WRITE, host, settingsFor, tokens, type Hosted } from '../support/service-settings.ts';

describe("a service's admin UI", () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let http_: Hosted;
  let chat: string;
  let script: string;
  const logger = memoryLogger();
  const household = newWireId();
  const page = Buffer.from(readPageFiles()['index.html']!.body).toString();

  before(async () => {
    db = await createTestDatabase('host_admin');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    chat = await tokens(issuer)({ tenants: { [household]: ['CHAT'] } });
    script = await tokens(issuer)({ tenants: { [household]: ['SCRIPT'] } });
    http_ = await host(settingsFor(db, issuer, { logger, http2Port: 0 }));
  });
  after(async () => {
    await http_.close();
    await issuer.close();
    await db.drop();
  });
  const get = (path: string, token?: string) => fetch(http_.url + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('gives anyone the page and how to sign in, on both ports', async () => {
    const session = http2Session(portOf(http_.http2!));
    for (const path of ['/admin', '/admin/', '/admin/items']) {
      assert.equal(await (await get(path)).text(), page, path);
      assert.equal((await http2Call(session, 'GET', path)).body.toString(), page, path);
    }
    const details = { app: { issuer: issuer.trustedIssuer.issuer, clientId: CLIENT_ID, audience: AUDIENCE, scopes: [READ, WRITE] }, tokenByHand: true };
    assert.deepEqual(await (await get('/admin/sign-in.json')).json(), details);
    assert.deepEqual(json(await http2Call(session, 'GET', '/admin/sign-in.json')), details);
    session.destroy();
  });

  it('gives the description only to a caller, whose operations the page then runs by the IDs it holds', async () => {
    const refused = await get('/admin/description.json');
    assert.deepEqual([refused.status, refused.headers.get('www-authenticate')], [401, 'Bearer']);
    const described = async (token: string) => (await get('/admin/description.json', token)).json();
    const { operations, tenantId } = await described(chat);
    assert.equal(tenantId, household);
    const documentId = (name: string) => operations.find((operation: { name: string }) => operation.name === name).documentId;
    assert.equal(documentId('addItem'), 'admin-ui:addItem');
    const added = await post(http_.url, chat, byId(documentId('addItem'), { title: 'From the page', kind: 'MOVIE' }));
    assert.equal(added.body.data?.addItem.item.title, 'From the page', JSON.stringify(added.body));
    const listed = await post(http_.url, chat, byId(documentId('items')));
    assert.deepEqual(listed.body.data?.items.items.map((item: { title: string }) => item.title), ['From the page'], JSON.stringify(listed.body));
    assert.notDeepEqual((await described(script)).operations, operations, 'another role is told of others');
    assert.equal((await post(http_.url, chat, byId('items-v1'))).status, 200, "and the service's own documents still run");
    assert.equal((await post(http_.url, chat, { query: DOCUMENTS['items-v1'] })).status, 400, 'and no other text does');
  });

  it('refuses everything else below /admin/ like any other path, before a body is read', async () => {
    for (const [method, path] of [['GET', '/admin/none.js'], ['POST', '/admin/'], ['DELETE', '/admin/sign-in.json']] as const) {
      const sent = `${method} ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 500000\r\nExpect: 100-continue\r\n\r\n`;
      const at = http_.sockets.length;
      const result = await rawRequest(http_.port, sent, { body: Buffer.alloc(500_000), bodyOnContinue: true, waitMs: 1000 });
      assert.equal(result.status, 401, path);
      assert.equal(http_.sockets[at]!.bytesRead, Buffer.byteLength(sent), path);
    }
    assert.equal((await get('/admin/none.js', chat)).status, 404);
    assert.deepEqual(logger.entries, []);
  });

  it('is like an unknown path while it is off, by its own switch or with GraphQL, and keeps no document ID', async () => {
    const documents = { ...DOCUMENTS, 'admin-ui:mine': DOCUMENTS['items-v1'] };
    for (const off of [{ adminUi: false }, { adminUi: true, surfaces: { graphql: false } }]) {
      const service = await host(settingsFor(db, issuer, { signInApp: 'not looked at' as never }), { documents, ...off });
      try {
        for (const path of ['/admin', '/admin/', '/admin/sign-in.json', '/admin/index.html']) {
          assert.equal((await fetch(service.url + path)).status, 401, path);
          assert.equal((await fetch(service.url + path, { headers: { authorization: `Bearer ${chat}` } })).status, 404, path);
        }
        if (off.surfaces) continue;
        assert.equal((await post(service.url, chat, byId('admin-ui:mine'))).status, 200);
        assert.notEqual((await post(service.url, chat, byId('admin-ui:items'))).status, 200);
      } finally {
        await service.close();
      }
    }
  });

  it("stops a service whose own document takes a reserved ID with admin-ui-surface's error, after the database has passed", async () => {
    const documents = { 'admin-ui:mine': DOCUMENTS['items-v1'] };
    await assert.rejects(host(settingsFor(db, issuer), { documents }), { name: 'AdminUiSetupError' });
    const unreachable = db.url(ROLES.service).replace(/:\d+\//, ':1/');
    await assert.rejects(host(settingsFor(db, issuer, { databaseUrl: unreachable, directDatabaseUrl: unreachable }), { documents }), { name: 'StartupCheckError' });
  });

  it('starts without a sign-in app in test mode, and in production needs one and takes no token by hand', async () => {
    const without = await host(settingsFor(db, issuer, { signInApp: undefined }));
    assert.deepEqual(await (await fetch(`${without.url}/admin/sign-in.json`)).json(), { app: null, tokenByHand: true });
    await without.close();

    const secure = httpsIssuer(issuer, 'issuer.example.test');
    const restore = standInKeysFetch([secure]);
    try {
      const production = { ...settingsFor(db, secure), mode: undefined };
      await assert.rejects(host({ ...production, signInApp: undefined }), (error: { problems: { name: string }[] }) => {
        assert.deepEqual(error.problems.map(({ name }) => name), ['signInApp']);
        return true;
      });
      const service = await host(production);
      const { app, tokenByHand } = await (await fetch(`${service.url}/admin/sign-in.json`)).json();
      assert.deepEqual([app.issuer, tokenByHand], ['https://issuer.example.test/', false]);
      await service.close();
    } finally {
      restore();
    }
  });

  // Last: it spends this process's budget.
  it('sends at most 64 MiB of page files from one process, whichever of its services is asked', async () => {
    const [largest, { body }] = Object.entries(readPageFiles()).sort(([, a], [, b]) => b.body.byteLength - a.body.byteLength)[0]!;
    let sent = 0;
    let status = 200;
    for (let i = 0; status === 200 && i < 1000; i++) {
      const response = await get(`/admin/${largest}`);
      status = response.status;
      sent += (await response.arrayBuffer()).byteLength;
    }
    assert.equal(status, 503);
    assert.ok(sent <= 64 * 1024 * 1024 && sent > 64 * 1024 * 1024 - 2 * body.byteLength, String(sent));
    assert.deepEqual(logger.entries.map(({ details }) => details), [{ code: 'page_file_limit' }]);
    const other = await host(settingsFor(db, issuer));
    assert.equal((await fetch(`${other.url}/admin/`)).status, 503);
    await other.close();
    assert.equal((await get('/admin/sign-in.json')).status, 200);
    assert.equal((await post(http_.url, chat, byId('items-v1'))).status, 200);
  });
});
