// What the host does to the whole process, seen from outside it: errors that
// escape everything else, SIGTERM, and settings from the environment alone.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import type { RequestFailureRecord } from '../../src/index.ts';
import { itemTableSql } from '../fixtures/media-wishlist/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { until } from '../support/http2.ts';
import { newWireId } from '../support/ids.ts';
import { PUBLIC_ADDRESS, tokens } from '../support/service-settings.ts';

const START_FILE = fileURLToPath(new URL('../fixtures/process/start.ts', import.meta.url));

describe('a service as a process', { concurrency: true }, () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let authorization: string;
  before(async () => {
    db = await createTestDatabase('host_process');
    await db.migrate(itemTableSql(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    authorization = `Bearer ${await tokens(issuer)({ tenants: { [newWireId()]: ['CHAT'] } })}`;
  });
  after(async () => {
    await issuer.close();
    await db.drop();
  });

  /** Starts the start file, and gives its lines so far, its exit code once it has one, and how to call and end it. */
  const run = async () => {
    const child = spawn(process.execPath, [START_FILE], {
      windowsHide: true,
      env: {
        SystemRoot: process.env['SystemRoot'],
        DATABASE_URL: db.url(ROLES.service),
        DIRECT_DATABASE_URL: db.url(ROLES.service),
        PUBLIC_ADDRESS,
        TRUSTED_ISSUERS: JSON.stringify([issuer.trustedIssuer]),
        PORT: '0',
        // None of these is a setting: every one would stop the service if the driver took it.
        PGHOST: 'nowhere.invalid', PGPORT: '1', PGUSER: 'nobody', PGPASSWORD: 'wrong', PGDATABASE: 'none', PGSSLMODE: 'verify-full', PGMAX: '0',
      },
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    let out = '';
    let err = '';
    child.stdout.on('data', (data) => (out += data));
    child.stderr.on('data', (data) => (err += data));
    const lines = () => out.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
    assert.ok(await until(() => lines().some((line) => line['started']) || child.exitCode !== null, 15_000));
    const started = lines().find((line) => line['started']);
    assert.ok(started, `it did not start: ${out}${err}`);
    const call = (query: string) => fetch(`http://127.0.0.1:${started['started'].http1Port}/api/items${query}`, { headers: { authorization } });
    return { child, exited, lines, started, call, stderr: () => err };
  };

  it('logs errors that escape, lets the calls in flight finish, and exits with code 1', async () => {
    const service = await run();
    assert.deepEqual([service.started['before'], service.started['during']], [[0, 0, 0], [1, 1, 1]]);
    const bystander = service.call('');
    const cause = service.call('?first=1');
    assert.equal((await bystander).status, 200, 'a call in flight is answered');
    assert.equal((await cause).status, 200);
    assert.equal(await service.exited, 1);
    const records = service.lines().filter((line) => line['level'] === 'error').map((line) => line['details'] as RequestFailureRecord);
    assert.deepEqual(records.map((record) => [record.surface, record.processError, record.errors[0]!.type]), [[null, true, 'Error'], [null, true, 'RangeError']]);
    assert.doesNotMatch(JSON.stringify(service.lines()) + service.stderr(), /Dune/, 'the message can hold a stored value');
  });

  it('closes on SIGTERM, takes its handlers away, and ends by itself with code 0', async () => {
    const service = await run();
    const inFlight = service.call('');
    await new Promise((resolve) => setTimeout(resolve, 150));
    service.child.stdin.write('SIGTERM\n');
    assert.equal((await inFlight).status, 200);
    assert.equal(await service.exited, 0);
    assert.deepEqual(service.lines().at(-1), { closed: true, after: [0, 0, 0] });
  });
});
