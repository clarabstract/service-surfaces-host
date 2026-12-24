// The host's limits on the admin UI's page files, with the times cut short,
// on real listeners of both protocols.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import type net from 'node:net';
import { readPageFiles } from 'graphql-admin-ui';
import { describeService } from 'graphql-command-runner';
import type { TokenCheck } from 'jwt-tenant-auth';
import { PAGE_FILE_ANSWER_MS, adminUiMounts } from '../../src/admin-ui.ts';
import { createHttp1Listener } from '../../src/http1-listener.ts';
import { createHttp2Listener } from '../../src/http2-listener.ts';
import { listen, type Listener } from '../../src/listener.ts';
import { PAGE_FILE_BYTES_PER_SPAN, PAGE_FILE_SPAN_MS, createPageFileBudget } from '../../src/page-file-budget.ts';
import { createRouter } from '../../src/router.ts';
import { noticingTokenless } from '../../src/tokenless-calls.ts';
import { service } from '../fixtures/media-wishlist/service.ts';
import { exchange } from '../support/http.ts';
import { http2Call, http2Session, openStreams, rawSession, until } from '../support/http2.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const MiB = 1024 * 1024;
const { NGHTTP2_CANCEL } = http2.constants;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const opened: Listener[] = [];
after(() => Promise.all(opened.map((listener) => (listener.cut(), listener.stop()))));

describe('the budget for page files', () => {
  it('is 64 MiB in each 10 minutes from the start, and a page file may take 60 seconds', () => {
    assert.deepEqual([PAGE_FILE_BYTES_PER_SPAN, PAGE_FILE_SPAN_MS, PAGE_FILE_ANSWER_MS], [64 * MiB, 600_000, 60_000]);
  });

  it('is never passed, takes nothing more once a file did not fit, and is whole again in the next span', () => {
    let now = 599_999;
    const { take } = createPageFileBudget(() => now, 10);
    assert.deepEqual([take(6), take(4), take(1), take(1)], ['counted', 'counted', 'refused first', 'refused'], 'exactly the limit fits');
    now = 600_000;
    assert.deepEqual([take(6), take(5), take(1)], ['counted', 'refused first', 'refused']);
    now = 5 * 600_000 + 1;
    assert.deepEqual([take(10), take(0)], ['counted', 'refused first']);
  });
});

describe('the admin UI behind the listeners', { concurrency: true }, () => {
  const { name, schema, entitySpecs } = service;
  const description = describeService({ name, schema, entitySpecs });
  const refusing: TokenCheck = noticingTokenless({
    trustedIssuers: ['https://issuer.example.test/'],
    authenticate: async () => ({ ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' }),
    authenticateInTenant: () => assert.fail('never asked'),
  } as TokenCheck);
  const small = { 'index.html': { contentType: 'text/html', body: '<p>é' }, 'assets/a.js': { contentType: 'text/javascript', body: Buffer.alloc(100, 'a') } };

  const opening = async (options: { files?: typeof small; limit?: number; answerMs?: number; tokenlessAnswerMs?: number }) => {
    const logger = memoryLogger();
    const { files = small, limit = 1024 * MiB, answerMs = 600, tokenlessAnswerMs = 200 } = options;
    const mounts = adminUiMounts(
      { service: description, tokenCheck: refusing, audience: 'https://x.example/mcp', files, mode: 'test', logger },
      { budget: createPageFileBudget(() => 0, limit), answerMs },
    );
    const route = createRouter({ mounts, discovery: null, tokenCheck: refusing, logger });
    const one = createHttp1Listener(route, { requestTimeoutMs: 5000, logger });
    const two = createHttp2Listener(route, { requestTimeoutMs: 5000, logger, tokenlessAnswerMs });
    opened.push(one, two);
    return { logger, one, two, http1: await listen(one.server, 0, '127.0.0.1', logger), http2: await listen(two.server, 0, '127.0.0.1', logger) };
  };

  it('cuts off a page file not taken in time over HTTP/1.1, by closing its connection', async () => {
    const { http1, one } = await opening({});
    // Windows takes an unread answer of any size off Node's hands, so the connection's writes are held here instead, as by a full buffer.
    one.server.prependListener('connection', (side: net.Socket) => {
      side._write = () => {};
      side._writev = () => {};
    });
    const result = await exchange(http1, ['GET /admin/assets/a.js HTTP/1.1\r\nHost: x\r\n\r\n'], { waitMs: 3000, halfOpen: false });
    assert.equal(result.raw, '');
    assert.ok(result.closedMs !== null && result.closedMs >= 580 && result.closedMs < 1500, `closed after ${result.closedMs} ms`);
  });

  it('cuts off a page file not taken in time over HTTP/2, by resetting its call and no other, and lets go of it', async () => {
    const { http2: port, two, logger } = await opening({});
    const open = openStreams(two.server as http2.Http2Server);
    const raw = await rawSession(port, { window: 0 });
    const startedAt = performance.now();
    raw.open(1, 'GET', '/admin/assets/a.js', {}, true);
    raw.open(3, 'GET', '/admin/sign-in.json', {}, true);
    assert.ok(await until(() => raw.resets.has(3)));
    assert.ok(performance.now() - startedAt < 550, 'the sign-in details have only the time a refusal has');
    assert.equal(raw.resets.has(1), false);
    assert.ok(await until(() => raw.resets.has(1)));
    assert.ok(performance.now() - startedAt >= 580);
    assert.deepEqual([raw.resets.get(1), raw.resets.get(3), raw.closed], [NGHTTP2_CANCEL, NGHTTP2_CANCEL, false]);
    assert.ok(await until(() => open.size === 0), [...open.values()].join(', '));
    assert.deepEqual(logger.entries, [], 'a client that reads nothing fills no log');
    raw.close();
  });

  it('leaves alone what was taken in time: a kept-open connection goes on after the time is up', async () => {
    const { http1, http2: port } = await opening({ answerMs: 300 });
    const get = 'GET /admin/assets/a.js HTTP/1.1\r\nHost: x\r\n\r\n';
    assert.deepEqual((await exchange(http1, [get, 600, get], { waitMs: 1000 })).statuses, [200, 200]);
    const session = http2Session(port);
    assert.equal((await http2Call(session, 'GET', '/admin/')).rstCode, 0);
    await pause(400);
    assert.equal((await http2Call(session, 'GET', '/admin/')).status, 200);
    session.destroy();
  });

  it('answers every further GET of a page file 503 once the budget is spent, logs the first, and goes on with the rest', async () => {
    // The page is 5 bytes: three of them fit, a fourth does not, whatever address asks for it.
    const { logger, http1, http2: port } = await opening({ limit: 16 });
    const base = `http://127.0.0.1:${http1}`;
    for (const path of ['/admin', '/admin/', '/admin/items?x=a.b']) assert.equal(await (await fetch(base + path)).text(), '<p>é', path);
    for (const path of ['/admin/index.html', '/admin', '/admin/a/b', '/admin/assets/a.js']) {
      const refused = await fetch(base + path);
      assert.deepEqual([refused.status, refused.headers.get('retry-after'), await refused.text()], [503, '600', ''], path);
    }
    const session = http2Session(port);
    const refused = await http2Call(session, 'GET', '/admin/');
    assert.deepEqual([refused.status, refused.headers['retry-after'], refused.body.length], [503, '600', 0]);
    session.destroy();
    assert.deepEqual(logger.entries.map(({ level, details }) => [level, details]), [['warn', { code: 'page_file_limit' }]]);

    const status = async (path: string, method = 'GET') => (await fetch(base + path, { method })).status;
    assert.equal(await status('/admin/sign-in.json'), 200);
    assert.equal(await status('/admin/', 'HEAD'), 200, 'a HEAD sends no body');
    for (const path of ['/admin/description.json', '/admin/none.js', '/adminx', '/ADMIN/']) assert.equal(await status(path), 401, path);
    assert.equal(await status('/admin/', 'POST'), 401);
  });

  it('counts exactly what the page package ships, by the address of each file', async () => {
    const files = readPageFiles();
    const total = Object.values(files).reduce((sum, { body }) => sum + body.byteLength, 0);
    const { http1 } = await opening({ files: files as never, limit: total });
    for (const [path, { contentType, body }] of Object.entries(files)) {
      const response = await fetch(`http://127.0.0.1:${http1}/admin/${path}`);
      assert.deepEqual([response.status, response.headers.get('content-type')], [200, contentType], path);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(body), path);
    }
    assert.equal((await fetch(`http://127.0.0.1:${http1}/admin/icon.svg`)).status, 503);
  });
});
