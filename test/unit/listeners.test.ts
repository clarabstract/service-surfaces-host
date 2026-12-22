// Each port's own limits, on a stand-in route, with the times cut short where
// the listener takes them as options.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http2 from 'node:http2';
import type http from 'node:http';
import { createHttp1Listener } from '../../src/http1-listener.ts';
import { createHttp2Listener, headerListSize } from '../../src/http2-listener.ts';
import { listen, type Listener } from '../../src/listener.ts';
import { exchange } from '../support/http.ts';
import { http2Call, http2Session, openStreams, rawSession, text, until } from '../support/http2.ts';
import { answeredWithoutToken } from '../../src/tokenless-calls.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const { NGHTTP2_CANCEL, NGHTTP2_ENHANCE_YOUR_CALM, NGHTTP2_NO_ERROR } = http2.constants;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const opened: Listener[] = [];
after(() => Promise.all(opened.map((listener) => (listener.cut(), listener.stop()))));

/** Answers with what it was asked, except on /never. */
const seen: { method: string; url: string; authorization: string | undefined }[] = [];
const route = (req: IncomingMessage, res: ServerResponse) => {
  seen.push({ method: req.method!, url: req.url!, authorization: req.headers.authorization });
  req.on('error', () => {});
  if (req.url === '/never') return;
  if (req.url === '/tokenless') setImmediate(answeredWithoutToken);
  res.end(`${req.method} ${req.url}`);
};
const logged = (logger: ReturnType<typeof memoryLogger>) => logger.entries.map((entry) => [entry.level, entry.details]);

describe('the HTTP/1.1 port', { concurrency: true }, () => {
  const opening = async (requestTimeoutMs = 1000) => {
    const logger = memoryLogger();
    const listener = createHttp1Listener(route, { requestTimeoutMs, logger });
    opened.push(listener);
    return { logger, listener, port: await listen(listener.server, 0, '127.0.0.1', logger) };
  };

  it('answers a request that is late, too large or malformed with a bare status, and closes', async () => {
    const { port, logger } = await opening();
    const cases: [string, number, string][] = [
      ['GET / HTTP/1.1\r\nHost: x\r\n', 408, 'late headers'],
      ['POST /never HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc', 408, 'a late body'],
      [`GET / HTTP/1.1\r\nHost: x\r\nX-Secret: ${'s'.repeat(17 * 1024)}\r\n\r\n`, 431, 'headers over 16 KiB'],
      ['POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n', 400, 'both lengths'],
      ['POST /never HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n', 400, 'a malformed chunk'],
    ];
    await Promise.all(
      cases.map(async ([sent, status, what]) => {
        const result = await exchange(port, [sent], { waitMs: 4500, halfOpen: false });
        assert.deepEqual(result.statuses, [status], what);
        assert.match(result.raw, /\r\nConnection: close\r\nContent-Length: 0\r\n\r\n$/, what);
        assert.ok(result.closedMs !== null && result.closedMs <= 3200, `${what}: closed after ${result.closedMs} ms`);
      }),
    );
    assert.equal(logger.entries.length, cases.length);
    for (const entry of logger.entries) {
      assert.equal(entry.level, 'warn');
      assert.deepEqual(Object.keys(entry.details!), ['code']);
      assert.match(String(entry.details!['code']), /^(HPE|ERR)_[A-Z0-9_]+$/);
    }
  });

  it('writes no second answer into one already owed or begun', async () => {
    const { port } = await opening();
    const owed = await exchange(port, ['GET /never HTTP/1.1\r\nHost: x\r\n\r\n', 50, 'NOT HTTP\r\n\r\n'], { waitMs: 2000, halfOpen: false });
    assert.deepEqual([owed.statuses, owed.closedMs !== null], [[], true]);
  });

  it('logs a failure to accept a connection by its code, and goes on', async () => {
    const { port, listener, logger } = await opening();
    listener.server.emit('error', Object.assign(new Error('accept'), { code: 'EMFILE' }));
    assert.deepEqual(logged(logger), [['warn', { code: 'EMFILE' }]]);
    assert.deepEqual((await exchange(port, ['GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'], { waitMs: 1000, halfOpen: false })).statuses, [200]);
  });

  it('closes a CONNECT that is never answered', async () => {
    const { port } = await opening(500);
    const never = await exchange(port, ['CONNECT /never HTTP/1.1\r\nHost: x\r\n\r\n'], { waitMs: 2000, halfOpen: false });
    assert.deepEqual([never.statuses, never.closedMs !== null && never.closedMs >= 400], [[], true]);
  });

  it('closes a kept-open connection after 5 seconds with no request', async () => {
    const { port } = await opening(30_000);
    const result = await exchange(port, ['GET / HTTP/1.1\r\nHost: x\r\n\r\n'], { waitMs: 7000, halfOpen: false });
    assert.deepEqual(result.statuses, [200]);
    assert.ok(result.closedMs !== null && result.closedMs >= 4900 && result.closedMs < 6200, `closed after ${result.closedMs} ms`);
  });

  it('routes CONNECT and any expectation like any other request, and makes two Authorization headers no token', async () => {
    const { port } = await opening();
    const from = seen.length;
    const connect = await exchange(port, ['CONNECT h.example:443 HTTP/1.1\r\nHost: h.example\r\n\r\n'], { waitMs: 1500, halfOpen: false });
    assert.deepEqual(connect.statuses, [200], 'answered by the route');
    assert.ok(connect.closedMs !== null, 'and its connection closed, since no timeout covers it');
    const expectation = await exchange(port, ['GET /odd HTTP/1.1\r\nHost: x\r\nExpect: something\r\nConnection: close\r\n\r\n'], { waitMs: 1500, halfOpen: false });
    assert.deepEqual(expectation.statuses, [200]);
    await exchange(port, ['GET /two HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\nConnection: close\r\n\r\n'], { waitMs: 1500, halfOpen: false });
    assert.equal(seen.slice(from).find((request) => request.url === '/two')?.authorization, 'Bearer a, Bearer b');
    assert.ok(seen.slice(from).some((request) => request.method === 'CONNECT'));
  });
});

describe('the HTTP/2 port', { concurrency: true }, () => {
  const opening = async (options: Partial<Parameters<typeof createHttp2Listener>[1]> = {}) => {
    const logger = memoryLogger();
    const listener = createHttp2Listener(route, { requestTimeoutMs: 5000, logger, ...options });
    opened.push(listener);
    return { logger, listener, port: await listen(listener.server, 0, '127.0.0.1', logger) };
  };

  it('counts decoded headers, 32 bytes a field included, whether or not the client acknowledged the settings', async () => {
    assert.equal(headerListSize(['ab', 'c', ':d', '']), 32 * 2 + 5);
    const { port, logger } = await opening();
    const raw = await rawSession(port, { acknowledge: false });
    const from = seen.length;
    // Small on the wire's own count, large on this one: 480 empty fields of 35 bytes and more each.
    raw.open(1, 'GET', '/large', { 'x-secret': 's'.repeat(17 * 1024) }, true);
    raw.open(3, 'GET', '/fits', { 'x-padding': 'p'.repeat(15 * 1024) }, true);
    assert.ok(await until(() => raw.resets.has(1) && raw.body(3).length > 0));
    assert.equal(raw.resets.get(1), NGHTTP2_ENHANCE_YOUR_CALM);
    assert.equal(raw.body(3).toString(), 'GET /fits', 'the other call goes on');
    assert.deepEqual(seen.slice(from).filter((request) => request.url === '/large'), [], 'before anything looked at it');
    assert.deepEqual(logged(logger), [['warn', { code: 'headers_too_large' }]]);
    raw.close();
  });

  it('closes a connection that has not delivered a header block in time, whatever else it sends', async () => {
    const { port } = await opening({ headersTimeoutMs: 400 });
    const startedAt = performance.now();
    const raw = await rawSession(port);
    const pings = setInterval(() => raw.ping(), 50).unref();
    assert.ok(await until(() => raw.closed, 2000));
    clearInterval(pings);
    assert.ok(performance.now() - startedAt >= 350);
  });

  it('closes a connection with no call open for the idle time, PINGs or not, and not while calls keep coming', async () => {
    const { port } = await opening({ idleSessionMs: 400 });
    const raw = await rawSession(port);
    raw.open(1, 'GET', '/', {}, true);
    const pings = setInterval(() => raw.ping(), 50).unref();
    const startedAt = performance.now();
    assert.ok(await until(() => raw.closed, 2000));
    clearInterval(pings);
    assert.ok(performance.now() - startedAt >= 350);
    assert.equal(raw.goaway, NGHTTP2_NO_ERROR);
    const client = http2Session(port);
    for (let i = 0; i < 5; i++) {
      assert.equal((await http2Call(client, 'GET', '/')).status, 200);
      await pause(200);
    }
    assert.equal(client.closed || client.destroyed, false);
    client.destroy();
  });

  it('closes an idle connection though a header block was begun on it and never finished', async () => {
    const { port } = await opening({ idleSessionMs: 300 });
    const raw = await rawSession(port);
    raw.open(1, 'GET', '/', {}, true);
    assert.ok(await until(() => raw.body(1).length > 0));
    raw.dangle(3);
    assert.ok(await until(() => raw.closed, 2500));
  });

  it('ends the connection of a client that never closes its side, when idle and when cut off', async () => {
    const connections = (listener: Listener) => new Promise<number>((resolve) => listener.server.getConnections((_, count) => resolve(count)));
    const using = async (idleSessionMs: number) => {
      const { port, listener } = await opening({ idleSessionMs });
      const raws = await Promise.all([rawSession(port, { keepOpen: true }), rawSession(port, { keepOpen: true })]);
      for (const raw of raws) raw.open(1, 'GET', '/', {}, true);
      assert.ok(await until(() => raws.every((raw) => raw.body(1).length > 0)));
      raws[1]!.dangle(3);
      return listener;
    };
    const idle = await using(300);
    await pause(1800);
    assert.equal(await connections(idle), 0, 'idle');
    const cut = await using(30_000);
    const stopped = cut.stop();
    await pause(200);
    assert.equal(await connections(cut), 2, 'told goodbye, and waited for');
    cut.cut();
    assert.equal(await Promise.race([stopped.then(() => 'stopped'), pause(1000)]), 'stopped');
  });

  it('keeps a connection with a call open, and resets that call once the grace has passed', async () => {
    const { port, logger } = await opening({ requestTimeoutMs: 300, callGraceMs: 700, idleSessionMs: 200 });
    const client = http2Session(port);
    const never = await http2Call(client, 'GET', '/never');
    assert.deepEqual([never.status, never.rstCode], [undefined, NGHTTP2_CANCEL]);
    assert.ok(never.ms >= 950 && never.ms < 2000, `reset after ${Math.round(never.ms)} ms`);
    assert.deepEqual(logged(logger), [['warn', { code: 'call_timeout' }]]);
    client.destroy();
  });

  it('resets a call whose body has not arrived in time, and the others go on', async () => {
    const { port, logger } = await opening({ requestTimeoutMs: 400 });
    const client = http2Session(port);
    const stalled = await http2Call(client, 'POST', '/never', {}, { stall: 'abc' });
    assert.deepEqual([stalled.status, stalled.rstCode], [undefined, NGHTTP2_CANCEL]);
    assert.ok(stalled.ms >= 350 && stalled.ms < 2400);
    assert.equal(text(await http2Call(client, 'GET', '/next')), 'GET /next');
    assert.deepEqual(logged(logger), [['warn', { code: 'request_timeout' }]]);
    client.destroy();
  });

  it('resets a call without a token whose client does not take the answer, and leaves one with a token be', async () => {
    const { port, listener, logger } = await opening({ tokenlessAnswerMs: 300 });
    const open = openStreams(listener.server as http2.Http2Server);
    const raw = await rawSession(port, { window: 0 });
    const startedAt = performance.now();
    raw.open(1, 'GET', '/tokenless', {}, true);
    raw.open(3, 'POST', '/tokenless');
    raw.open(5, 'GET', '/', {}, true);
    assert.ok(await until(() => raw.resets.size === 2 && open.size === 1));
    assert.ok(performance.now() - startedAt >= 250);
    assert.deepEqual([...raw.resets], [[1, NGHTTP2_CANCEL], [3, NGHTTP2_CANCEL]]);
    await pause(300);
    assert.deepEqual([...open.values()], ['5 /']);
    assert.deepEqual([raw.closed, logged(logger)], [false, []]);
    raw.close();
  });

  it('routes CONNECT and any expectation, and makes two Authorization headers no token', async () => {
    const { port } = await opening();
    const from = seen.length;
    const raw = await rawSession(port);
    raw.open(1, 'GET', '/two', [['authorization', 'Bearer a'], ['authorization', 'Bearer b']], true);
    raw.open(3, 'GET', '/odd', { expect: 'something' }, true);
    raw.connect(5, 'h.example:443');
    assert.ok(await until(() => raw.body(1).length > 0 && raw.body(3).length > 0 && raw.body(5).length > 0), 'all three were answered by the route');
    assert.equal(seen.slice(from).find((request) => request.url === '/two')?.authorization, 'Bearer a, Bearer b');
    raw.close();
  });

  it('closes a connection whose client resets more calls than the burst allows', async () => {
    const { port } = await opening();
    const raw = await rawSession(port);
    for (let i = 0; i < 1100 && !raw.closed; i++) {
      raw.open(1 + 2 * i, 'GET', '/never', {}, true);
      raw.reset(1 + 2 * i);
      if (i % 50 === 0) await pause(1);
    }
    assert.ok(await until(() => raw.closed, 3000));
  });
});
