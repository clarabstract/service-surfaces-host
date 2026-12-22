// The host writes the failures it catches itself in the form the runner logs
// an operation's, with a copy of the runner's rules. This has both record the
// same errors.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandRunner, type FailureRecord } from 'graphql-command-runner';
import { requestFailure } from '../../src/failure-record.ts';
import { itemTableSql, service } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { newWireId } from '../support/ids.ts';

describe('a failure record', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('host_records');
    await db.migrate(itemTableSql(ROLES.service));
  });
  after(() => db.drop());

  it('is written for anything thrown, even what throws when it is looked at', () => {
    const hostile = new Proxy({}, { getPrototypeOf() { throw new Error('no'); }, get() { throw new Error('no'); } });
    assert.deepEqual(requestFailure(null, hostile, true), {
      surface: null,
      errors: [{ type: 'object', code: null, schema: null, table: null, column: null, constraint: null, stack: [] }],
      processError: true,
    });
  });

  it("holds the same as the runner's for the same error", async () => {
    class OddError extends Error {}
    const chain = Array.from({ length: 15 }).reduce<Error>((cause, _, i) => new TypeError(`level ${i}`, { cause }), new Error('root'));
    const looped = new Error('loop') as Error & { cause?: unknown };
    looped.cause = looped;
    const thrown: unknown[] = [
      new Error('plain'),
      new OddError('secret\n    at fake (/secret/file.js:1:1)'),
      Object.assign(new Error('coded'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('coded'), { code: 'ERR_INVALID_ARG_TYPE' }),
      Object.assign(new Error('coded'), { code: 'SECRET_VALUE' }),
      Object.assign(new Error('coded'), { code: 'CONNECT_TIMEOUT' }),
      Object.assign(new Error('coded'), { code: '23505' }),
      new Error('caused', { cause: 'a string' }),
      new Error('caused', { cause: null }),
      Object.assign(new Error('x'), { stack: undefined }),
      new AggregateError([new Error('inner')], 'many'),
      chain, looped, 'a string', 42, null, { code: 'ENOENT' },
    ];
    let current: () => Promise<never> = () => Promise.reject(new Error('unset'));
    let caught: unknown;
    const records: FailureRecord[] = [];
    const sql = db.connect(ROLES.service);
    const { surfaces: _s, connectService: _c, ...definition } = service;
    const runner = await createCommandRunner({
      ...definition,
      sql,
      wallCheck: { connectionUrl: db.url(ROLES.service) },
      logFailure: (record) => void records.push(record),
      handlers: {
        ...service.handlers,
        async addItem({ tx }) {
          try {
            if (current === fromDatabase) await tx`insert into item (id, title, kind) values (gen_random_uuid(), 'Dune', 'opera')`;
            return await current();
          } catch (error) {
            caught = error;
            throw error;
          }
        },
      },
    });
    const fromDatabase = () => Promise.reject(new Error('the database took it'));
    const run = async () => {
      records.length = 0;
      await runner.execute({ caller: { userId: newWireId(), tenantId: newWireId(), roles: ['CHAT'], scopes: ['media-wishlist:write'] }, document: 'mutation { addItem(title: "x", kind: MOVIE) { item { id } } }', surface: 'rest' } as never);
      assert.equal(records.length, 1);
      assert.deepEqual(requestFailure('rest', caught), { surface: 'rest', errors: records[0]!.errors, processError: false });
    };
    for (const error of thrown) {
      current = () => Promise.reject(error);
      await run();
    }
    current = fromDatabase;
    await run();
    assert.equal(records[0]!.errors[0]!.code, '23514');
    assert.equal(records[0]!.errors[0]!.table, 'item');
  });
});
