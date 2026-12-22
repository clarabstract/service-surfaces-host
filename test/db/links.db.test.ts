// A link from one entity to another gives only the linked entity's ID, over
// GraphQL as elsewhere, whichever way the handler returned it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { ServiceDefinitionError } from '../../src/index.ts';
import { BOOK_ID, SERVICE_NAME, SHELF_IDS, calls, service } from '../fixtures/library/service.ts';
import { createTestDatabase, type TestDatabase } from '../support/cluster.ts';
import { byId, post } from '../support/http.ts';
import { encodeId, newWireId } from '../support/ids.ts';
import { host, settingsFor, type Hosted } from '../support/service-settings.ts';

const PUBLIC_ADDRESS = 'https://library.example.test';
const BOOK = service.documents!['book-v1']!;
const PAST_THE_LINK = '{ book(wholeShelves: true) { title shelf { id name } } }';

describe('a service with links, in development mode', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let http_: Hosted;
  let member: string;
  const settings = (mode: string) => settingsFor(db, issuer, { mode, publicAddress: PUBLIC_ADDRESS });
  const [first, second] = SHELF_IDS.map((id) => encodeId(id)!);

  before(async () => {
    db = await createTestDatabase('host_links');
    issuer = await startLocalIssuer({ mode: 'test' });
    http_ = await host(settings('development'), service);
    member = await issuer.issueToken({
      audience: `${PUBLIC_ADDRESS}/mcp`,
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
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.match(body.errors[0].message, /Book\.shelf/);
    assert.equal(calls.book, before);
  });

  it('refuses to start when a registered document reads past a link’s ID, naming the document and the field', async () => {
    for (const mode of ['development', 'test']) {
      await assert.rejects(
        host(settings(mode), { ...service, documents: { 'book-v1': BOOK, 'book-v2': PAST_THE_LINK } }),
        (error: unknown) => error instanceof ServiceDefinitionError && error.message.includes('book-v2') && !error.message.includes('book-v1'),
        mode,
      );
    }
  });
});
