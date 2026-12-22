// What the host takes out of a log line, held to the rules jwt-tenant-auth's
// callerOrRefusal uses, and what a bad logger can do: nothing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { format } from 'node:util';
import { callerOrRefusal } from 'jwt-tenant-auth';
import { cleanLogger, cleanedText } from '../../src/clean-logger.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const JWT = `${part({ alg: 'RS256' })}.${part({ sub: 'user' })}.c2lnbmF0dXJl`;

/** Text with tokens in every form a log line might carry one, and text that holds none. */
const TEXTS = [
  JWT, `token=${JWT};`, `"${JWT}"`, `x.${JWT}.y`, JWT.slice(0, JWT.indexOf('.') + 5), JWT.replace('.', '. '),
  'Bearer abc', 'bearer: abc def', 'BEARER="abc"', 'Bearer Bearer abc', 'Bearer%20abc', 'Bearer\\"abc', "Authorization: 'Bearer abc', next", 'Bearer', 'forbearers abc', 'a bearer token is required',
  'www.example.test/a.b.c', '1.2.3', `${part({})}.x.y`, `${Buffer.from('{ "a": 1}').toString('base64url')}.x.y`, `a.${part({ b: 1 })}`, 'plain text', '',
];

describe('the cleaned logger', () => {
  it('takes tokens out of text exactly as callerOrRefusal does', async () => {
    for (const text of TEXTS) {
      const logger = memoryLogger();
      await callerOrRefusal(() => Promise.reject(new Error(text)), logger, { note: text });
      const details = logger.entries[0]!.details!;
      assert.equal(cleanedText(text), details['note'], JSON.stringify(text));
    }
  });

  it('takes tokens out of nested details, field names and errors as callerOrRefusal does', async () => {
    const context = { authorization: `Bearer ${JWT}`, Bearer: 'secret', 'x-bearer:': 'secret two', [JWT]: 1, list: [JWT, { deep: { token: JWT } }], when: new Date(0), nothing: null, count: 3, fn() {} };
    const [theirs, ours] = [memoryLogger(), memoryLogger()];
    await callerOrRefusal(() => Promise.reject(new Error('x')), theirs, context);
    cleanLogger(ours).error('x', context);
    const { error: _error, ...expected } = theirs.entries[0]!.details!;
    assert.deepEqual(ours.entries[0]!.details, expected);
    assert.doesNotMatch(JSON.stringify(ours.entries), /secret|eyJ/);
  });

  it('takes a database URL out whole, up to white space or a quote, leaving its scheme', () => {
    assert.equal(cleanedText('at postgres://u:p@h:5432/d?x=1#y, then'), 'at postgres:// then');
    assert.equal(cleanedText('"postgresql://u:p@h/d" POSTGRES://U:P@H \'postgres://a\''), '"postgresql://" POSTGRES:// \'postgres://\'');
    const logger = memoryLogger();
    cleanLogger(logger).error('failed: postgres://u:hunter2@h/d', { cause: new Error('no postgres://u:hunter2@h/d', { cause: new Error('postgres://u:hunter2@h') }), 'postgres://u:hunter2@h': 1 });
    assert.doesNotMatch(JSON.stringify(logger.entries), /hunter2/);
    assert.equal((logger.entries[0]!.details!['cause'] as { message: string }).message, 'no postgres://');
  });

  it('logs an error by its name, message, stack and causes alone, and survives loops and throwing getters', () => {
    const logger = memoryLogger();
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    const error = Object.assign(new Error('x'), { detail: 'Key (title)=(Dune)', self: null as unknown });
    error.self = error;
    cleanLogger(logger).warn('x', { loop, error });
    assert.doesNotMatch(JSON.stringify(logger.entries), /Dune/);
    cleanLogger(logger).warn('x', { get bad() { throw new Error('no'); } });
    assert.equal(logger.entries.length, 2);
  });

  it('writes to the console on one line, a failure\'s stack included, when there is no logger', (t) => {
    const written = t.mock.method(console, 'error', () => {});
    cleanLogger().error('100%s\nfailed', { errors: [{ type: 'Error', stack: ['file:///a.js:1:1', 'file:///b.js:2:2'] }] });
    const line = format(...written.mock.calls[0]!.arguments);
    assert.match(line, /^100%s failed \{/);
    assert.match(line, /a\.js:1:1.*b\.js:2:2/);
    assert.doesNotMatch(line, /\n/);
  });

  it('writes an object that holds itself once, however many ways it does', () => {
    const logger = memoryLogger();
    const loop: Record<string, unknown> = { of: 'x' };
    for (let i = 0; i < 20; i++) loop[`again${i}`] = loop;
    cleanLogger(logger).warn('loop', { loop, twice: [loop] });
    const [entry] = logger.entries;
    assert.ok(JSON.stringify(entry!.details).length < 2000);
    assert.equal((entry!.details as { loop: { of: string } }).loop.of, 'x');
  });

  it('is unmoved by a logger that throws or rejects', async () => {
    const rejected: unknown[] = [];
    const onRejection = (reason: unknown) => rejected.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      cleanLogger({ error() { throw new Error('full disk'); }, warn: (() => Promise.reject(new Error('offline'))) as never }).error('x');
      cleanLogger({ error() {}, warn: (async () => { throw new Error('offline'); }) as never }).warn('x', {});
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    assert.deepEqual(rejected, []);
  });
});
