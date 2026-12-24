// The fixture service's settings and tokens, shared by the db tests, and a
// way to start it that lets a test look at the servers the host doesn't
// expose.
import http from 'node:http';
import type http2 from 'node:http2';
import net from 'node:net';
import type { LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { startService, type HostedService, type RunningService, type ServiceSettings } from '../../src/index.ts';
import { DOCUMENTS, SERVICE_NAME, service } from '../fixtures/media-wishlist/service.ts';
import { ROLES, type TestDatabase } from './cluster.ts';
import { observe, type Listening } from './http.ts';
import { newWireId } from './ids.ts';
import { memoryLogger } from './memory-logger.ts';

export { DOCUMENTS };
export const PUBLIC_ADDRESS = 'https://wishlist.example.test';
/** The service's one audience: its MCP endpoint's address. */
export const AUDIENCE = `${PUBLIC_ADDRESS}/mcp`;
export const READ = `${SERVICE_NAME}:read`;
export const WRITE = `${SERVICE_NAME}:write`;
/** The admin page's app at the issuer. */
export const CLIENT_ID = 'admin-page-app';
export const DISCOVERY_PATH = '/.well-known/oauth-protected-resource/mcp';

export interface TokenRequest {
  tenants: Record<string, string[]>;
  defaultTenant?: string;
  scopes?: string[];
  audience?: string;
  expiresIn?: number;
  userId?: string;
}

/** A token from the issuer for this service's audience, with both scopes unless told otherwise. */
export function tokens(issuer: Pick<LocalIssuer, 'issueToken'>) {
  return (request: TokenRequest) =>
    issuer.issueToken({
      audience: request.audience ?? AUDIENCE,
      userId: request.userId ?? newWireId(),
      tenants: request.tenants,
      scopes: request.scopes ?? [READ, WRITE],
      ...(request.defaultTenant ? { defaultTenant: request.defaultTenant } : {}),
      ...(request.expiresIn !== undefined ? { expiresIn: request.expiresIn } : {}),
    });
}

/** Settings in test mode, which lets the token check list the local issuer (plain http on loopback), on any free HTTP/1.1 port. */
export function settingsFor(db: TestDatabase, issuer: Pick<LocalIssuer, 'trustedIssuer'>, overrides: Partial<ServiceSettings> = {}): ServiceSettings {
  return {
    databaseUrl: db.url(ROLES.service),
    directDatabaseUrl: db.url(ROLES.service),
    publicAddress: PUBLIC_ADDRESS,
    trustedIssuers: [issuer.trustedIssuer],
    signInApp: { issuer: issuer.trustedIssuer.issuer, clientId: CLIENT_ID },
    http1Port: 0,
    mode: 'test',
    logger: memoryLogger(),
    ...overrides,
  };
}

export interface Hosted extends Listening {
  readonly running: RunningService;
  readonly http1: http.Server | undefined;
  readonly http2: http2.Http2Server | undefined;
  /** The address each server was told to listen on: undefined is every one. */
  readonly hosts: (string | undefined)[];
}

/**
 * Starts a service and keeps hold of its servers, by standing in for `listen`
 * while it starts. Whatever address the host asks for is recorded, and the
 * loopback one used: a test never opens a port to the network.
 */
export async function host(settings: ServiceSettings, overrides: Partial<HostedService> = {}): Promise<Hosted> {
  const servers: net.Server[] = [];
  const hosts: (string | undefined)[] = [];
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, options: net.ListenOptions, ...rest: unknown[]) {
    servers.push(this);
    hosts.push(options.host);
    return (listen as Function).call(this, { ...options, host: '127.0.0.1' }, ...rest);
  } as typeof listen;
  let running: RunningService;
  try {
    running = await startService({ ...service, ...overrides }, settings);
  } finally {
    net.Server.prototype.listen = listen;
  }
  const http1 = servers.find((server): server is http.Server => server instanceof http.Server);
  const second = servers.find((server) => server !== http1) as unknown as http2.Http2Server | undefined;
  const listening = http1 ? observe(http1) : { port: 0, url: '', sockets: [], connections: [], closed: () => Promise.reject(new Error('no HTTP/1.1 port')) };
  return { ...listening, running, http1, http2: second, hosts, close: () => running.close() };
}
