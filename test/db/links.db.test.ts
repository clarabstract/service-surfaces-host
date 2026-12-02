// A link from one entity to another gives only the linked entity's ID, over
// GraphQL as elsewhere, whichever way the handler returned it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { createService, encodeId, newWireId, type ServiceSettings } from '../../src/index.ts';
import { BOOK_ID, SCHEMA_FILES, SERVICE_NAME, SHELF_IDS, calls, handlers } from '../fixtures/library/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { byId, listen, post, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const PUBLIC_BASE_URL = 'https://library.example.test';
const BOOK = 'query Book($whole: Boolean!) { book(wholeShelves: $whole) { id title shelf { id } alsoOn { id } } }';
const PAST_THE_LINK = '{ book(wholeShelves: true) { title shelf { id name } } }';
const REFUSAL = "A link gives only the linked entity's ID, so Book.shelf may select only id; this document selects name.";

describe('a service with links, in development mode', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let http_: Listening;
  let member: string;
  let settings: ServiceSettings;
  const [first, second] = SHELF_IDS.map((id) => encodeId(id)!);

  before(async () => {
    db = await createTestDatabase('host_links');
    issuer = await startLocalIssuer({ mode: 'test' });
    settings = {
      serviceName: SERVICE_NAME,
      mode: 'development',
      schemaFiles: SCHEMA_FILES,
      handlers,
      database: { url: db.url(ROLES.service), max: 2 },
      tokenCheck: { trustedIssuers: [issuer.trustedIssuer] },
      publicBaseUrl: PUBLIC_BASE_URL,
      graphql: { registeredDocuments: { 'book-v1': BOOK } },
      // Connect needs a generated descriptor, which this fixture doesn't have.
      surfaces: { connect: false },
      logger: memoryLogger(),
    };
    http_ = await listen(await createService(settings));
    member = await issuer.issueToken({
      audience: `${PUBLIC_BASE_URL}/mcp`,
      userId: newWireId(),
      tenants: { [newWireId()]: ['MEMBER'] },
      scopes: [`${SERVICE_NAME}:read`],
    });
  });
  after(async () => {
    await http_.close();
    await issuer.close();
    await db.drop();
  });

  it('gives each link as the linked entity’s ID over GraphQL, whether the handler returned whole entities or bare IDs', async () => {
    for (const whole of [true, false]) {
      for (const request of [{ query: BOOK, variables: { whole } }, byId('book-v1', { whole })]) {
        const { status, body } = await post(http_.url, member, request);
        assert.equal(status, 200, JSON.stringify(body));
        assert.deepEqual(body, { data: { book: { id: encodeId(BOOK_ID), title: 'Dune', shelf: { id: first }, alsoOn: [{ id: first }, { id: second }] } } });
      }
    }
  });

  it('gives the same links as bare IDs on another surface, for both forms', async () => {
    for (const whole of [true, false]) {
      const response = await fetch(`${http_.url}/jsonrpc`, {
        method: 'POST',
        headers: { authorization: `Bearer ${member}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'book', params: { wholeShelves: whole } }),
      });
      assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: { id: encodeId(BOOK_ID), title: 'Dune', shelf: first, alsoOn: [first, second] } });
    }
  });

  it('refuses a document that reads past a link’s ID as bad input, naming the field, and runs nothing', async () => {
    const before = calls.book;
    const { body } = await post(http_.url, member, { query: PAST_THE_LINK });
    assert.deepEqual(body, { errors: [{ message: REFUSAL, extensions: { code: 'BAD_USER_INPUT' } }] });
    assert.equal(calls.book, before);
  });

  it('refuses to start when a registered document reads past a link’s ID, naming the document and the field', async () => {
    for (const mode of ['development', 'test']) {
      await assert.rejects(
        createService({ ...settings, mode, graphql: { registeredDocuments: { 'book-v1': BOOK, 'book-v2': PAST_THE_LINK } } }),
        (error: unknown) => error instanceof TypeError && error.message.includes(`registered document "book-v2": ${REFUSAL}`) && !error.message.includes('"book-v1"'),
        mode,
      );
    }
  });
});
