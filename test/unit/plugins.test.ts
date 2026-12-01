import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createYoga, createSchema } from 'graphql-yoga';
import { CALLER_KEY, encodeId, newId, type Caller } from 'graphql-command-runner';
import { useAuthenticateBeforeBody } from '../../src/authenticate-plugin.ts';
import { useRequestBodyLimit } from '../../src/body-limit-plugin.ts';
import { listen, postHead, rawRequest } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const callers = new Map<string, Caller>(
  Array.from({ length: 20 }, (_, i) => [`token-${i}`, { userId: encodeId(newId())!, tenantId: encodeId(newId())!, roles: ['R'], scopes: [] }]),
);

describe('the token check and body limit on a bare Yoga', () => {
  let server: http.Server;
  let http_: Awaited<ReturnType<typeof listen>>;
  let resolverRuns = 0;
  const logger = memoryLogger();

  before(async () => {
    const yoga = createYoga({
      schema: createSchema({
        typeDefs: 'type Query { tenant: String } type Mutation { echo(text: String): String }',
        resolvers: {
          Query: {
            tenant: async (_: unknown, __: unknown, context: Record<string, Caller>) => {
              resolverRuns++;
              await new Promise((r) => setTimeout(r, Math.random() * 10));
              return context[CALLER_KEY]?.tenantId ?? null;
            },
          },
          Mutation: { echo: (_: unknown, args: { text: string }) => args.text },
        },
      }),
      maxRequestBodySize: false,
      logging: false,
      plugins: [
        useAuthenticateBeforeBody((headers) => {
          const token = /^Bearer (.+)$/.exec(headers.get('authorization') ?? '')?.[1];
          if (token === 'throws') throw new Error('issuer unreachable');
          return token ? callers.get(token) : undefined;
        }, logger),
        useRequestBodyLimit(1000),
      ],
    });
    server = http.createServer((req, res) => void yoga(req, res));
    http_ = await listen(server);
  });
  after(async () => {
    await http_.close();
  });

  const post = (token: string | undefined, body: string) =>
    fetch(`${http_.url}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
    });

  it('puts each request’s own caller in its GraphQL context, under concurrency', async () => {
    const tokens = [...callers.keys()];
    const results = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const token = tokens[i % tokens.length]!;
        const response = await post(token, JSON.stringify({ query: '{ tenant }' }));
        const body = (await response.json()) as { data: { tenant: string } };
        return body.data.tenant === callers.get(token)!.tenantId;
      }),
    );
    assert.ok(results.every(Boolean));
  });

  it('answers 401 with WWW-Authenticate: Bearer and Connection: close, and runs nothing', async () => {
    const runs = resolverRuns;
    const response = await post(undefined, JSON.stringify({ query: '{ tenant }' }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.equal(response.headers.get('connection'), 'close');
    assert.deepEqual(await response.json(), { errors: [{ message: 'A valid bearer token is required.', extensions: { code: 'UNAUTHENTICATED' } }] });
    assert.equal(resolverRuns, runs);
  });

  it('answers 401 before the parser sees a body that is not even JSON', async () => {
    const response = await post(undefined, '{ this is not json');
    assert.equal(response.status, 401);
  });

  it('answers 401 to a request with no token that holds its body back, without reading it', async () => {
    const head = postHead({ 'Content-Length': '500' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: 'x'.repeat(500), bodyDelayMs: 1500, waitMs: 3000 });
    assert.equal(result.status, 401);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });

  it('answers 500, masked, and logs, when authenticate throws', async () => {
    const response = await post('throws', JSON.stringify({ query: '{ tenant }' }));
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('connection'), 'close');
    assert.doesNotMatch(await response.text(), /issuer/);
    assert.ok(logger.entries.some((e) => JSON.stringify(e.details).includes('issuer unreachable')));
  });

  it('lets an authenticated body up to the limit through', async () => {
    const body = JSON.stringify({ query: 'mutation ($t: String) { echo(text: $t) }', variables: { t: 'a'.repeat(900) } });
    assert.ok(Buffer.byteLength(body) <= 1000);
    const response = await post('token-1', body);
    assert.equal(response.status, 200);
  });

  it('answers 413 with Connection: close to a stated length over the limit', async () => {
    const response = await post('token-1', JSON.stringify({ query: 'mutation ($t: String) { echo(text: $t) }', variables: { t: 'a'.repeat(2000) } }));
    assert.equal(response.status, 413);
    assert.equal(response.headers.get('connection'), 'close');
  });

  it('answers 413 with Connection: close to a chunked body that crosses the limit', async () => {
    const payload = Buffer.from(JSON.stringify({ query: '{ tenant }', extensions: { pad: 'p'.repeat(1500) } }));
    const chunked = Buffer.concat([Buffer.from(`${payload.length.toString(16)}\r\n`), payload, Buffer.from('\r\n0\r\n\r\n')]);
    const result = await rawRequest(http_.port, postHead({ Authorization: 'Bearer token-1', 'Transfer-Encoding': 'chunked' }), { body: chunked });
    assert.equal(result.status, 413);
    assert.match(result.head, /connection: close/i);
  });

  it('lets a chunked body under the limit through', async () => {
    const payload = Buffer.from(JSON.stringify({ query: '{ tenant }' }));
    const chunked = Buffer.concat([Buffer.from(`${payload.length.toString(16)}\r\n`), payload, Buffer.from('\r\n0\r\n\r\n')]);
    const result = await rawRequest(http_.port, postHead({ Authorization: 'Bearer token-1', 'Transfer-Encoding': 'chunked' }), { body: chunked, waitMs: 1000 });
    assert.equal(result.status, 200);
    assert.match(result.text, new RegExp(callers.get('token-1')!.tenantId));
  });
});
