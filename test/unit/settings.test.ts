// The settings and the host's part of a definition: what each rule refuses,
// that every problem is named at once, and that no value is ever repeated.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { ServiceConfigurationError, describeDeployment, settingsFromEnvironment, startService, type HostedServiceDefinition } from '../../src/index.ts';
import { poolOptions, readDatabaseUrl, urlOf } from '../../src/database-url.ts';
import { cleanedText } from '../../src/clean-logger.ts';
import { Problems } from '../../src/errors.ts';
import { modeOf, readSettings, readSignInApp } from '../../src/settings.ts';
import { service } from '../fixtures/media-wishlist/service.ts';

// Whatever this machine adds to them, the tests start from Node's own authorities.
tls.setDefaultCACertificates([...tls.rootCertificates]);

const LOOPBACK = 'postgres://service_login:hunter2@127.0.0.1:5432/wishlist?sslmode=disable';
const REMOTE = 'postgres://service_login:hunter2@db.example.test/wishlist?sslmode=verify-full';
const ISSUER = { issuer: 'https://issuer.example.test/', keysUrl: 'https://issuer.example.test/.well-known/jwks.json', claims: { provider: 'auth0', namespace: 'https://claims.example.test/' } };
/** A certificate authority made for this test. Its key was thrown away. */
const OTHER_AUTHORITY = `-----BEGIN CERTIFICATE-----
MIIBizCCATGgAwIBAgIUe0osc3qzdoQKFp6XqkQzND8lah4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPb3RoZXIgYXV0aG9yaXR5MCAXDTI2MTIyMjE5MDM1MVoYDzIx
MjYxMTI4MTkwMzUxWjAaMRgwFgYDVQQDDA9vdGhlciBhdXRob3JpdHkwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAT4uS5oFLo1JrGrDIjqqJqPadYn1lHBpXo5veRb
1XAEPL8UeGAJM547QGtpRtrJkdnbSavOUnYTtMH+rU0R/TqUo1MwUTAdBgNVHQ4E
FgQUf/d5Zg9twqrv7uMlXedJx98yk4IwHwYDVR0jBBgwFoAUf/d5Zg9twqrv7uMl
XedJx98yk4IwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiAGKTvV
fICWwH/xgWo77kimI0K8Gf9nqi+Ytn3HNXWNngIhANqOqoEmSfxu4uW6e5Q0CNBL
p0DXhYL20+scO+kaeuqL
-----END CERTIFICATE-----
`;
const base = { databaseUrl: REMOTE, directDatabaseUrl: REMOTE, publicAddress: 'https://wishlist.example.test', trustedIssuers: [ISSUER], http1Port: 8080 };

/** The problems of the base settings with some replaced; one given as undefined is left out. */
function problemsOf(overrides: Record<string, unknown>): Problems['found'] {
  const problems = new Problems();
  readSettings(Object.fromEntries(Object.entries({ ...base, ...overrides }).filter(([, value]) => value !== undefined)) as never, problems);
  for (const problem of problems.found) {
    assert.ok(problem.message.startsWith(problem.name), problem.message);
    assert.doesNotMatch(problem.message, /hunter2|secret/, 'no value is repeated');
  }
  return problems.found;
}
const namesOf = (overrides: Record<string, unknown>) => problemsOf(overrides).map((problem) => problem.name);
const both = (url: unknown, mode?: string) => namesOf({ databaseUrl: url, directDatabaseUrl: url, mode });

describe('the settings', () => {
  it('are taken with their defaults', () => {
    const problems = new Problems();
    const read = readSettings(base as never, problems);
    assert.deepEqual(problems.found, []);
    assert.deepEqual([read.mode, read.maxRequestBodyBytes, read.requestTimeoutMs, read.publicOrigin, read.http2Port], ['production', 1048576, 30_000, 'https://wishlist.example.test', undefined]);
    assert.deepEqual(read.tokenCheck.trustedIssuers, [ISSUER.issuer]);
  });

  it('are refused all at once, whatever type they have, by startService too', async () => {
    const all = ['databaseUrl', 'directDatabaseUrl', 'publicAddress', 'trustedIssuers', 'http1Port', 'signInApp'];
    for (const settings of [undefined, null, 'x', 7, [], {}]) {
      await assert.rejects(startService(service, settings as never), (error: unknown) => {
        assert.ok(error instanceof ServiceConfigurationError);
        assert.equal(error.name, 'ServiceConfigurationError');
        assert.deepEqual(error.problems.map((problem) => problem.name), all);
        assert.equal(error.message, error.problems.map((problem) => problem.message).join('\n'));
        return true;
      });
    }
    await assert.rejects(startService(undefined as never, base as never), ServiceConfigurationError);
  });

  it('take only the exact names as development and test mode', () => {
    for (const mode of ['development', 'test']) assert.equal(modeOf(mode), mode);
    for (const mode of [undefined, null, 'Test', 'TEST', 'dev', ' test', 'development ', 1, ['test'], { toString: () => 'test' }]) assert.equal(modeOf(mode), 'production');
  });

  it('take the public address as an https origin, and http on loopback in development and test only', () => {
    const originOf = (publicAddress: unknown, mode?: string) => {
      const problems = new Problems();
      const read = readSettings({ ...base, publicAddress, mode } as never, problems);
      return problems.found.length ? undefined : read.publicOrigin;
    };
    assert.equal(originOf('https://Wishlist.Example.org:443/'), 'https://wishlist.example.org');
    assert.equal(originOf('https://wishlist.example.org:8443'), 'https://wishlist.example.org:8443');
    for (const address of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://127.9.9.9', 'http://[::1]:3000']) {
      assert.ok(originOf(address, 'test'), address);
      assert.ok(originOf(address, 'development'), address);
      assert.equal(originOf(address), undefined, `${address} in production`);
    }
    for (const address of [
      'http://wishlist.example.org', 'http://localhost.example.org', 'https://x.example/a', 'https://x.example//', 'https://x.example?', 'https://x.example/?q', 'https://x.example#',
      'https://secret:secret@x.example', 'https://@x.example', ' https://x.example', 'https://x.example ', 'https://x.example\n', 'https:\\\\x.example', 'https:x.example', 'x.example', 'ftp://x.example', '', null, 7, ['https://x.example'],
    ]) assert.equal(originOf(address, 'test'), undefined, JSON.stringify(address));
  });

  it('name the issuer the token check refuses by its index, never by its value', () => {
    for (const trustedIssuers of [[], {}, 'https://issuer.example.test/', null, [null], ['x'], [{ ...ISSUER, issuer: 'http://secret.example/' }], [{ ...ISSUER, claims: undefined }]]) {
      assert.deepEqual(namesOf({ trustedIssuers }), ['trustedIssuers'], JSON.stringify(trustedIssuers));
    }
    const [problem] = problemsOf({ trustedIssuers: [ISSUER, { ...ISSUER, keysUrl: 'https://secret.example/keys' }] });
    assert.match(problem!.message, /index 1/);
    assert.match(problemsOf({ trustedIssuers: [ISSUER, ISSUER] })[0]!.message, /twice/);
    // Still named while the audience can't be worked out.
    assert.deepEqual(namesOf({ trustedIssuers: [null], publicAddress: 'nope' }), ['publicAddress', 'trustedIssuers']);
  });

  it('need one port or two that differ, unless both are 0', () => {
    assert.deepEqual(namesOf({ http1Port: undefined }), ['http1Port']);
    assert.deepEqual(namesOf({ http1Port: undefined, http2Port: 8080 }), []);
    assert.deepEqual(namesOf({ http1Port: 0, http2Port: 0 }), []);
    assert.deepEqual(namesOf({ http2Port: 8080 }), ['http2Port']);
    for (const port of [-1, 65536, 80.5, '8080', null, true, NaN]) {
      assert.deepEqual(namesOf({ http1Port: port }), ['http1Port'], String(port));
      assert.deepEqual(namesOf({ http2Port: port }), ['http2Port'], String(port));
    }
  });

  it('hold the limits to their ranges, and the logger to its two functions', () => {
    for (const bytes of [0, -1, 1.5, '1', null, NaN, Infinity]) assert.deepEqual(namesOf({ maxRequestBodyBytes: bytes }), ['maxRequestBodyBytes'], String(bytes));
    for (const seconds of [0, -1, 3600.1, '30', null, NaN, Infinity]) assert.deepEqual(namesOf({ requestTimeoutSeconds: seconds }), ['requestTimeoutSeconds'], String(seconds));
    for (const seconds of [0.5, 3600]) assert.deepEqual(namesOf({ requestTimeoutSeconds: seconds }), []);
    for (const logger of [null, {}, 'console', { error() {} }]) assert.deepEqual(namesOf({ logger }), ['logger']);
    assert.deepEqual(namesOf({ logger: console }), []);
  });
});

describe("the admin UI's sign-in app", () => {
  const app = { issuer: ISSUER.issuer, clientId: 'abc' };
  const named = (overrides: Record<string, unknown>) => {
    const problems = new Problems();
    readSignInApp({ ...base, ...overrides } as never, problems);
    for (const { name, message } of problems.found) {
      assert.ok(message.startsWith(name), message);
      assert.doesNotMatch(message, /secret/, 'no value is repeated');
    }
    return problems.found.map(({ name }) => name);
  };

  it('is needed in production alone', () => {
    for (const mode of [undefined, 'production', 'Test']) assert.deepEqual(named({ mode }), ['signInApp'], String(mode));
    for (const mode of ['test', 'development']) assert.deepEqual(named({ mode }), [], mode);
    assert.deepEqual(named({ signInApp: app }), []);
  });

  it('is refused in every mode when it breaks a rule', () => {
    for (const mode of [undefined, 'test', 'development']) {
      for (const signInApp of [null, 'secret', 7, [], [app], true]) assert.deepEqual(named({ mode, signInApp }), ['signInApp'], JSON.stringify(signInApp));
      for (const issuer of [undefined, 'https://secret.example/', ISSUER.issuer.slice(0, -1), 7]) assert.deepEqual(named({ mode, signInApp: { ...app, issuer } }), ['signInApp.issuer'], String(issuer));
      for (const clientId of [undefined, '', 7]) assert.deepEqual(named({ mode, signInApp: { ...app, clientId } }), ['signInApp.clientId'], String(clientId));
      assert.deepEqual(named({ mode, signInApp: {} }), ['signInApp.issuer', 'signInApp.clientId']);
    }
  });

  it('stops startService together with every other problem, and is not looked at while the admin UI is off', async () => {
    const names = async (overrides: object, settings: object) => {
      try {
        await startService({ ...service, ...overrides }, { ...base, http1Port: 'x', ...settings } as never);
        return assert.fail('it started');
      } catch (error) {
        assert.ok(error instanceof ServiceConfigurationError, String(error));
        return error.problems.map(({ name }) => name);
      }
    };
    assert.deepEqual(await names({}, {}), ['http1Port', 'signInApp']);
    assert.deepEqual(await names({ adminUi: false }, { signInApp: 'x' }), ['http1Port']);
    assert.deepEqual(await names({ adminUi: 'no' }, {}), ['http1Port', 'adminUi'], 'nothing asks for a sign-in app as well');
    assert.deepEqual(await names({ surfaces: { graphql: false } }, { signInApp: 'x' }), ['http1Port']);
  });
});

describe('a database URL', () => {
  const NAMES = ['databaseUrl', 'directDatabaseUrl'];
  it('has to say verify-full in production, unless its host is a loopback IP address', () => {
    for (const sslmode of ['disable', 'allow', 'prefer', 'require', 'verify-ca']) {
      assert.deepEqual(both(REMOTE.replace('verify-full', sslmode)), NAMES, sslmode);
      assert.deepEqual(both(REMOTE.replace('verify-full', sslmode), 'test'), [], sslmode);
    }
    for (const host of ['127.0.0.1', '127.1.2.3', '[::1]']) assert.deepEqual(both(LOOPBACK.replace('127.0.0.1', host)), [], host);
    for (const host of ['localhost', '127.0.0.1.example.org', '[::ffff:127.0.0.1]', '0.0.0.0', '[::]', '10.0.0.1']) assert.deepEqual(both(LOOPBACK.replace('127.0.0.1', host)), NAMES, host);
    for (const mode of ['Test', 'staging']) assert.deepEqual(both(REMOTE.replace('verify-full', 'require'), mode), NAMES);
  });

  it('is refused in every mode for sslmode not given exactly once, a second host, or any other parameter', () => {
    const bad = [
      'postgres://u:hunter2@h.example/d',
      `${LOOPBACK}&sslmode=disable`,
      `${LOOPBACK}&sslmode=verify-full`,
      LOOPBACK.replace('disable', 'none'),
      LOOPBACK.replace('sslmode', 'SSLMODE'),
      'postgres://u:hunter2@a.example,b.example/d?sslmode=disable',
      'postgres://u:hunter2@a.example:5432,b.example:5432/d?sslmode=disable',
      'postgres://u:hunter2@a.example%2Cb.example/d?sslmode=disable',
      'postgres://u:hunter2@%2Fvar%2Frun/d?sslmode=disable',
      'postgres://u:hunter2@/d?sslmode=disable',
      'postgres:///d?sslmode=disable&host=h.example',
      `${LOOPBACK}&host=other.example`,
      `${LOOPBACK}&hostaddr=10.0.0.1`,
      `${LOOPBACK}&sslrootcert=/etc/secret.pem`,
      `${LOOPBACK}&options=-csearch_path%3Dx`,
      `${LOOPBACK}&max=500`,
      `${LOOPBACK}&channel_binding=maybe`,
      `${LOOPBACK}&channel_binding=require&channel_binding=disable`,
      `${LOOPBACK}&application_name=a&application_name=b`,
      `${LOOPBACK}#x`,
      LOOPBACK.replace('5432', '0'),
      LOOPBACK.replace('hunter2', 'hunter2%'),
      LOOPBACK.replace('hunter2', 'hunter2%00'),
      LOOPBACK.replace('hunter2', 'hunter2?secret'),
      LOOPBACK.replace('service_login:hunter2@', ''),
      LOOPBACK.replace('postgres:', 'mysql:'),
      'not a url hunter2',
      '',
      null,
      5432,
      { href: LOOPBACK },
    ];
    for (const url of bad) for (const mode of [undefined, 'test', 'development']) assert.deepEqual([...new Set(both(url, mode))], NAMES, JSON.stringify(url));
    assert.deepEqual(both(`${LOOPBACK}&channel_binding=require&application_name=wishlist`, 'test'), []);
  });

  const read = (url: string) => readDatabaseUrl('databaseUrl', url, false, new Problems())!;

  it('gives the driver every setting parsed, with nothing left to the environment', () => {
    const verified = poolOptions(read('postgresql://us%40er:p%2Fss%3Fw@DB.example.test:6543/my%20db?sslmode=verify-full&channel_binding=require&application_name=app'), 'media-wishlist') as unknown as Record<string, any>;
    assert.deepEqual([verified['host'], verified['port'], verified['user'], verified['password'](), verified['database']], ['db.example.test', 6543, 'us@er', 'p/ss?w', 'my db']);
    assert.deepEqual(verified['ssl'], { ca: [...tls.rootCertificates], rejectUnauthorized: true });
    assert.deepEqual([verified['max'], verified['channel_binding'], verified['connection'], verified['debug']], [10, 'require', { application_name: 'app' }, false]);
    const plain = poolOptions(read('postgres://user@h.example?sslmode=disable'), 'media-wishlist') as unknown as Record<string, any>;
    assert.deepEqual([plain['port'], plain['password'](), plain['database'], plain['ssl'], plain['connection']], [5432, '', 'user', false, { application_name: 'media-wishlist' }]);
    for (const mode of ['allow', 'prefer', 'require']) assert.equal((poolOptions(read(`postgres://u@h.example/d?sslmode=${mode}`), 'x') as unknown as Record<string, any>)['ssl'], mode);
  });

  it('is written afresh for the direct connection, and reads the same again', () => {
    for (const url of ['postgresql://us%40er:p%2Fs%3As%3Fw%23@db.example.test:6543/my%20db?sslmode=verify-full&channel_binding=require&application_name=a%26b', LOOPBACK, 'postgres://u:p@[::1]/d?sslmode=disable', "postgres://u:pa'ss(!*)@h.example/d'b?sslmode=disable"]) {
      const written = urlOf(read(url), 'media-wishlist');
      assert.deepEqual(read(written), { channelBinding: 'prefer', applicationName: 'media-wishlist', ...read(url) }, url);
      assert.equal(cleanedText(written), 'postgres://', 'and is taken out of a log line whole');
    }
  });

  it('gives each pool connection its own lifetime', () => {
    const { max_lifetime: lifetime } = poolOptions(read(LOOPBACK), 'x') as unknown as { max_lifetime: () => number };
    assert.notEqual(lifetime(), lifetime());
  });

  it('leaves the pool nothing to take from a PG variable', () => {
    const options = poolOptions(read(LOOPBACK), 'media-wishlist') as unknown as Record<string, unknown>;
    const parsed = () => {
      const { max_lifetime: _m, backoff: _b, timers: _t, passfile: _p, ...rest } = (postgres({ ...options } as never) as unknown as { options: Record<string, unknown> }).options;
      return JSON.parse(JSON.stringify({ ...rest, pass: typeof rest['pass'], parsers: undefined, serializers: undefined }));
    };
    const clean = parsed();
    const names = ['HOST', 'PORT', 'USER', 'USERNAME', 'PASSWORD', 'DATABASE', 'APPNAME', 'SSL', 'SSLMODE', ...Object.keys(clean).map((name) => name.toUpperCase()), 'TARGETSESSIONATTRS', 'CHANNELBINDING'].map((name) => `PG${name}`);
    const before = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = '7';
    try {
      assert.deepEqual(parsed(), clean);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('is refused in production for the direct connection while Node trusts other authorities than its own', () => {
    tls.setDefaultCACertificates([...tls.rootCertificates, OTHER_AUTHORITY]);
    try {
      assert.deepEqual(namesOf({}), ['directDatabaseUrl']);
      assert.deepEqual(both(LOOPBACK), []);
      assert.deepEqual(namesOf({ mode: 'test' }), []);
    } finally {
      tls.setDefaultCACertificates([...tls.rootCertificates]);
    }
  });

  it("tells every way of changing Node's authorities", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'authorities-'));
    const file = join(directory, 'other.pem');
    writeFileSync(file, OTHER_AUTHORITY);
    const code = `import(${JSON.stringify(new URL('../../src/database-url.ts', import.meta.url).href)}).then((m) => console.log(m.trustsBundledAuthoritiesOnly()))`;
    const { NODE_USE_SYSTEM_CA: _s, NODE_EXTRA_CA_CERTS: _e, NODE_OPTIONS: _o, ...env } = process.env;
    const says = async (flags: string[], variables: Record<string, string> = {}) =>
      (await promisify(execFile)(process.execPath, [...flags, '-e', code], { env: { ...env, ...variables } })).stdout.trim();
    try {
      const given = await Promise.all([
        says([]),
        says(['--use-bundled-ca']),
        says([], { NODE_EXTRA_CA_CERTS: file }),
        says(['--use-openssl-ca']),
        says(['--use-openssl-ca'], { SSL_CERT_FILE: file }),
        says([], { NODE_OPTIONS: '--use-openssl-ca' }),
      ]);
      assert.deepEqual(given, ['true', 'true', 'false', 'false', 'false', 'false']);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('is refused in production for the direct connection while Node is told to check no certificate', () => {
    const before = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    try {
      assert.deepEqual(namesOf({}), ['directDatabaseUrl']);
      assert.deepEqual(both(LOOPBACK), []);
    } finally {
      if (before === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = before;
    }
  });
});

describe('settingsFromEnvironment', () => {
  const required = { DATABASE_URL: LOOPBACK, DIRECT_DATABASE_URL: REMOTE, PUBLIC_ADDRESS: 'https://x.example', TRUSTED_ISSUERS: JSON.stringify([ISSUER]) };
  const problems = (environment: Record<string, string | undefined>) => {
    try {
      settingsFromEnvironment(environment);
      return [];
    } catch (error) {
      assert.ok(error instanceof ServiceConfigurationError);
      assert.doesNotMatch(error.message, /hunter2|secret/);
      return error.problems.map((problem) => problem.name);
    }
  };

  it('reads each variable in its form, and leaves out what is not there', () => {
    assert.deepEqual(settingsFromEnvironment({ ...required, MODE: 'test', NODE_ENV: 'development' }), { databaseUrl: LOOPBACK, directDatabaseUrl: REMOTE, publicAddress: 'https://x.example', trustedIssuers: [ISSUER] });
    const { databaseUrl: _1, directDatabaseUrl: _2, publicAddress: _3, trustedIssuers: _4, ...rest } = settingsFromEnvironment({ ...required, HTTP1_PORT: '80', HTTP2_PORT: '81', MAX_REQUEST_BODY_BYTES: '5', REQUEST_TIMEOUT_SECONDS: '7', PORT: 'ignored' });
    assert.deepEqual(rest, { http1Port: 80, http2Port: 81, maxRequestBodyBytes: 5, requestTimeoutSeconds: 7 });
  });

  it('reads SIGN_IN_APP as a JSON object, and leaves its rules and its absence to startService', () => {
    const signInApp = { issuer: ISSUER.issuer, clientId: 'abc' };
    assert.deepEqual(settingsFromEnvironment({ ...required, SIGN_IN_APP: JSON.stringify(signInApp) }).signInApp, signInApp);
    for (const SIGN_IN_APP of ['', ' ']) assert.equal('signInApp' in settingsFromEnvironment({ ...required, SIGN_IN_APP }), false);
    for (const SIGN_IN_APP of ['secret', '[]', 'null', '"x"', '7']) assert.deepEqual(problems({ ...required, SIGN_IN_APP }), ['SIGN_IN_APP'], SIGN_IN_APP);
  });

  it('takes PORT as the HTTP/1.1 port only when neither port has a variable of its own', () => {
    const ports = (environment: Record<string, string>) => {
      const { http1Port, http2Port } = settingsFromEnvironment({ ...required, ...environment });
      return [http1Port, http2Port];
    };
    assert.deepEqual(ports({ PORT: '8080' }), [8080, undefined]);
    assert.deepEqual(ports({ PORT: '8080', HTTP2_PORT: '8080' }), [undefined, 8080]);
    assert.deepEqual(ports({ PORT: '8080', HTTP1_PORT: ' ', HTTP2_PORT: '' }), [8080, undefined]);
    assert.deepEqual(problems({ ...required, PORT: '80a' }), ['PORT']);
    assert.deepEqual(problems({ ...required, PORT: '80a', HTTP1_PORT: 'x' }), ['HTTP1_PORT']);
  });

  it('names every variable that is missing or out of form', () => {
    assert.deepEqual(problems({ DATABASE_URL: ' \t' }), ['DATABASE_URL', 'DIRECT_DATABASE_URL', 'PUBLIC_ADDRESS', 'TRUSTED_ISSUERS']);
    for (const TRUSTED_ISSUERS of ['secret', '{"a":1}', 'null', '"x"']) assert.deepEqual(problems({ ...required, TRUSTED_ISSUERS }), ['TRUSTED_ISSUERS']);
    for (const digits of ['1.5', '-1', '1e3', '0x10', ' 80', '٣']) assert.deepEqual(problems({ ...required, HTTP1_PORT: digits, MAX_REQUEST_BODY_BYTES: digits }), ['HTTP1_PORT', 'MAX_REQUEST_BODY_BYTES'], digits);
  });
});

describe('describeDeployment', () => {
  const { handlers: _handlers, ...definition } = service;

  it('says what a setup needs, as plain JSON, without handlers', () => {
    const description = describeDeployment(definition);
    assert.deepEqual(JSON.parse(JSON.stringify(description)), description);
    assert.deepEqual(
      { ...description, settings: undefined, roles: description.roles.map((role) => role.name) },
      { name: 'media-wishlist', scopes: { read: 'media-wishlist:read', write: 'media-wishlist:write' }, roles: ['CHAT', 'SCRIPT'], audiencePath: '/mcp', surfaces: ['graphql', 'rest', 'jsonrpc', 'connect', 'mcp'], adminUi: { signInReturnPath: '/admin/' }, schemas: ['public'], settings: undefined },
    );
    assert.deepEqual(description.settings.map((s) => [s.setting, s.variable, s.required, s.secret]), [
      ['databaseUrl', 'DATABASE_URL', true, true],
      ['directDatabaseUrl', 'DIRECT_DATABASE_URL', true, true],
      ['publicAddress', 'PUBLIC_ADDRESS', true, false],
      ['trustedIssuers', 'TRUSTED_ISSUERS', true, false],
      ['http1Port', 'HTTP1_PORT', false, false],
      ['http2Port', 'HTTP2_PORT', false, false],
      ['maxRequestBodyBytes', 'MAX_REQUEST_BODY_BYTES', false, false],
      ['requestTimeoutSeconds', 'REQUEST_TIMEOUT_SECONDS', false, false],
      ['signInApp', 'SIGN_IN_APP', true, false],
    ]);
  });

  it('says whether the admin UI is on, and needs its sign-in app only then', () => {
    const told = (overrides: Partial<HostedServiceDefinition>) => {
      const { adminUi, settings } = describeDeployment({ ...definition, ...overrides });
      return [adminUi, settings.at(-1)];
    };
    const setting = (required: boolean) => ({ setting: 'signInApp', variable: 'SIGN_IN_APP', required, secret: false });
    assert.deepEqual(told({ adminUi: true }), [{ signInReturnPath: '/admin/' }, setting(true)]);
    assert.deepEqual(told({ adminUi: false }), [null, setting(false)]);
    assert.deepEqual(told({ adminUi: true, surfaces: { graphql: false } }), [null, setting(false)], 'off without GraphQL');
  });

  it('never looks at handlers, and gives surfaces in order and schemas unchecked', () => {
    const watched = Object.defineProperty({ ...definition, surfaces: { mcp: false, graphql: true, rest: false }, schemas: ['b', 'a', 'b'] }, 'handlers', {
      enumerable: true,
      get: () => assert.fail('handlers was read'),
    });
    const description = describeDeployment(watched);
    assert.deepEqual([description.surfaces, description.schemas], [['graphql', 'jsonrpc', 'connect'], ['b', 'a', 'b']]);
    assert.deepEqual(describeDeployment(watched), description);
  });

  it("throws the runner's own error for the definition, and its own for surfaces and connectService", () => {
    assert.throws(() => describeDeployment({ ...definition, schema: 'type Query' }), { name: 'ServiceDefinitionError' });
    const problems = (overrides: Partial<Record<keyof HostedServiceDefinition, unknown>>) => {
      try {
        describeDeployment({ ...definition, ...overrides } as HostedServiceDefinition);
        return [];
      } catch (error) {
        assert.ok(error instanceof ServiceConfigurationError, String(error));
        return error.problems.map((problem) => problem.name);
      }
    };
    const off = { graphql: false, rest: false, jsonrpc: false, connect: false, mcp: false };
    assert.deepEqual(problems({ surfaces: off }), ['surfaces']);
    assert.deepEqual(problems({ surfaces: { ...off, mcp: true }, connectService: 'ignored while it is off' }), []);
    assert.deepEqual(problems({ surfaces: { grpc: true, rest: 'no' } }), ['surfaces.grpc', 'surfaces.rest']);
    for (const surfaces of [null, [], 'rest']) assert.deepEqual(problems({ surfaces }), ['surfaces'], String(surfaces));
    for (const connectService of [undefined, null, {}, 'x', { typeName: 'x' }]) assert.deepEqual(problems({ connectService }), ['connectService'], String(connectService));
    const api = { ...service.connectService!, typeName: 'api' };
    assert.deepEqual(problems({ connectService: api }), ['connectService'], "a path that is the REST surface's");
    const admin = { ...service.connectService!, typeName: 'admin' };
    assert.deepEqual(problems({ connectService: admin }), ['connectService'], "a path that is the admin UI's");
    for (const off of [{ adminUi: false }, { surfaces: { graphql: false } }]) assert.deepEqual(problems({ connectService: admin, ...off }), []);
    for (const adminUi of [null, 0, 'false', {}]) assert.deepEqual(problems({ adminUi, surfaces: { graphql: false } }), ['adminUi'], String(adminUi));
  });
});
