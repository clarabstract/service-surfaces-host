import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSettings, SURFACE_NAMES, type ServiceSettings } from '../../src/settings.ts';
import { loginDiscovery } from '../../src/login-discovery.ts';
import { MediaWishlistService } from '../fixtures/media-wishlist/gen/media_wishlist_pb.js';

const base = {
  serviceName: 'media-wishlist',
  schemaFiles: [],
  handlers: {},
  database: 'postgres://nobody@127.0.0.1/none',
  tokenCheck: { trustedIssuers: [] },
  publicBaseUrl: 'https://wishlist.example.test',
  connect: { service: MediaWishlistService },
} satisfies ServiceSettings;

const problemsOf = (overrides: Record<string, unknown>) => readSettings({ ...base, ...overrides } as ServiceSettings).problems;

describe('readSettings', () => {
  it('switches every surface on when none is named', () => {
    const { read, problems } = readSettings(base);
    assert.deepEqual(problems, []);
    assert.deepEqual([...read.surfacesOn].sort(), [...SURFACE_NAMES].sort());
    assert.equal(read.maxRequestBodySize, 1024 * 1024);
    assert.equal(read.publicOrigin, 'https://wishlist.example.test');
  });

  it('switches off exactly the surfaces set to false', () => {
    const { read } = readSettings({ ...base, surfaces: { mcp: false, rest: false, graphql: true } });
    assert.deepEqual([...read.surfacesOn].sort(), ['connect', 'graphql', 'jsonrpc']);
  });

  it('accepts all five surface names', () => {
    const { problems } = readSettings({ ...base, surfaces: { graphql: false, connect: false, mcp: false, rest: false, jsonrpc: false } });
    assert.deepEqual(problems, []);
  });

  it('refuses Connect switched on without the generated service descriptor, and needs none with it off', () => {
    for (const connect of [undefined, {}, { service: null }, { service: { typeName: 'x' } }, { service: 'MediaWishlistService' }]) {
      const problems = problemsOf({ connect });
      assert.equal(problems.length, 1, JSON.stringify(connect));
      assert.match(problems[0]!, /connect\.service must be the service descriptor.*surfaces: \{ connect: false \}/);
    }
    assert.deepEqual(problemsOf({ connect: undefined, surfaces: { connect: false } }), []);
  });

  it('refuses an unknown surface or a switch that is not a boolean', () => {
    assert.match(problemsOf({ surfaces: { grpc: false } }).join('\n'), /unknown surface "grpc"/);
    assert.match(problemsOf({ surfaces: { mcp: 'off' } }).join('\n'), /surfaces\.mcp must be true or false/);
    assert.match(problemsOf({ surfaces: ['mcp'] }).join('\n'), /surfaces must be an object/);
  });

  it('refuses an injected authenticate', () => {
    assert.match(problemsOf({ authenticate: async () => ({ ok: true }) }).join('\n'), /authenticate is not a setting/);
  });

  it('refuses a public base URL that is not an https origin', () => {
    for (const bad of ['http://wishlist.example.test', 'https://wishlist.example.test/api', 'https://wishlist.example.test/?x', 'https://u:p@wishlist.example.test', 'not a url', undefined]) {
      for (const mode of [undefined, 'development', 'test']) {
        assert.ok(problemsOf({ publicBaseUrl: bad, mode }).some((p) => p.startsWith('publicBaseUrl')), `${bad} in ${mode}`);
      }
    }
    assert.deepEqual(problemsOf({ publicBaseUrl: 'https://wishlist.example.test/' }), []);
  });

  it('allows a plain-http loopback public base URL only in development or test mode', () => {
    for (const loopback of ['http://127.0.0.1:8080', 'http://localhost:3000', 'http://[::1]:3000']) {
      for (const mode of ['development', 'test']) assert.deepEqual(problemsOf({ publicBaseUrl: loopback, mode }), [], `${loopback} in ${mode}`);
      for (const mode of [undefined, 'production', 'staging', 'Test']) {
        assert.ok(problemsOf({ publicBaseUrl: loopback, mode }).some((p) => p.startsWith('publicBaseUrl')), `${loopback} in ${mode}`);
      }
    }
  });

  it('runs in production unless the mode is exactly development or test', () => {
    assert.equal(readSettings(base).read.mode, 'production');
    for (const mode of ['development', 'test']) assert.equal(readSettings({ ...base, mode }).read.mode, mode);
    for (const mode of ['production', 'Development', ' test', 'dev', '', 'staging', 1, null]) {
      assert.equal(readSettings({ ...base, mode } as ServiceSettings).read.mode, 'production', String(mode));
    }
  });

  it('never reads NODE_ENV or any other environment variable for the mode', () => {
    const saved = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'development';
    try {
      assert.equal(readSettings(base).read.mode, 'production');
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
  });

  it('makes the MCP endpoint’s address the one audience', () => {
    assert.equal(readSettings(base).read.audience, 'https://wishlist.example.test/mcp');
    assert.equal(readSettings({ ...base, publicBaseUrl: 'https://wishlist.example.test/' }).read.audience, 'https://wishlist.example.test/mcp');
  });

  it('refuses settings the host sets itself or that are set once for the service', () => {
    const problems = problemsOf({
      tokenCheck: { trustedIssuers: [], audience: 'https://wishlist.example.test', mode: 'development', tenantHeader: 'X-Tenant-Id' },
      graphql: { mode: 'development' },
    });
    assert.equal(problems.length, 4);
    assert.match(problems.join('\n'), /tokenCheck\.audience is not a setting/);
    assert.match(problems.join('\n'), /tokenCheck\.mode is not a setting/);
    assert.match(problems.join('\n'), /tokenCheck\.tenantHeader is not a setting.*Tenant-Id/);
    assert.match(problems.join('\n'), /graphql\.mode is not a setting/);
  });

  it('refuses a body limit that is not a whole number of bytes', () => {
    for (const bad of [0, -1, 1.5, '1024', Number.NaN]) assert.equal(problemsOf({ maxRequestBodySize: bad }).length, 1, String(bad));
  });

  it('takes a request timeout in seconds, 30 by default, and refuses one that is not positive and finite or is over an hour', () => {
    assert.equal(readSettings(base).read.requestTimeoutSeconds, 30);
    assert.equal(readSettings({ ...base, requestTimeoutSeconds: 0.5 }).read.requestTimeoutSeconds, 0.5);
    assert.equal(readSettings({ ...base, requestTimeoutSeconds: 3600 }).read.requestTimeoutSeconds, 3600);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 3601, '30']) assert.equal(problemsOf({ requestTimeoutSeconds: bad }).length, 1, String(bad));
  });

  it('names every problem at once', () => {
    assert.equal(problemsOf({ serviceName: 'a b', publicBaseUrl: 'ftp://x', surfaces: { soap: true } }).length, 3);
  });
});

describe('loginDiscovery', () => {
  it('describes the MCP endpoint as the resource, at the RFC 9728 path for it', () => {
    const discovery = loginDiscovery({ publicOrigin: 'https://wishlist.example.test', trustedIssuers: ['https://a.example/', 'https://b.example/'], serviceName: 'media-wishlist' });
    assert.equal(discovery.path, '/.well-known/oauth-protected-resource/mcp');
    assert.equal(discovery.url, 'https://wishlist.example.test/.well-known/oauth-protected-resource/mcp');
    assert.deepEqual(JSON.parse(discovery.body), {
      resource: 'https://wishlist.example.test/mcp',
      authorization_servers: ['https://a.example/', 'https://b.example/'],
      scopes_supported: ['media-wishlist:read', 'media-wishlist:write'],
      bearer_methods_supported: ['header'],
    });
  });
});
