import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readSettings, SURFACE_NAMES, type ServiceSettings } from '../../src/settings.ts';
import { loginDiscovery } from '../../src/login-discovery.ts';

const base = {
  serviceName: 'media-wishlist',
  schemaFiles: [],
  handlers: {},
  database: 'postgres://nobody@127.0.0.1/none',
  tokenCheck: { audience: 'https://wishlist.example.test', trustedIssuers: [] },
  publicBaseUrl: 'https://wishlist.example.test',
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
      assert.ok(problemsOf({ publicBaseUrl: bad }).some((p) => p.startsWith('publicBaseUrl')), String(bad));
    }
    for (const good of ['https://wishlist.example.test/', 'http://127.0.0.1:8080', 'http://localhost:3000', 'http://[::1]:3000']) {
      assert.deepEqual(problemsOf({ publicBaseUrl: good }), [], good);
    }
  });

  it('refuses a body limit that is not a whole number of bytes', () => {
    for (const bad of [0, -1, 1.5, '1024', Number.NaN]) assert.equal(problemsOf({ maxRequestBodySize: bad }).length, 1, String(bad));
  });

  it('names every problem at once', () => {
    assert.equal(problemsOf({ serviceName: 'a b', publicBaseUrl: 'ftp://x', surfaces: { soap: true } }).length, 3);
  });
});

describe('loginDiscovery', () => {
  it('describes the MCP endpoint as the resource, at the RFC 9728 path for it', () => {
    const discovery = loginDiscovery({ publicOrigin: 'https://wishlist.example.test', trustedIssuers: ['https://a.example/', 'https://b.example/'], serviceName: 'media-wishlist' });
    assert.equal(discovery.path, '/.well-known/oauth-protected-resource/mcp');
    assert.deepEqual(JSON.parse(discovery.body), {
      resource: 'https://wishlist.example.test/mcp',
      authorization_servers: ['https://a.example/', 'https://b.example/'],
      scopes_supported: ['media-wishlist:read', 'media-wishlist:write'],
      bearer_methods_supported: ['header'],
    });
  });
});
