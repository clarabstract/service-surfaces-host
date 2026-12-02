import type postgres from 'postgres';
import type { Handler, Logger } from 'graphql-command-runner';
import { runModeOf, type RunMode, type TokenCheckSettings } from 'jwt-tenant-auth';
import type { ConnectSurfaceOptions } from 'connect-surface';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, isBodySizeLimit } from 'node-http-refusal';
import { MCP_PATH } from './login-discovery.ts';

/** The five surfaces a service serves by default. */
export const SURFACE_NAMES = ['graphql', 'connect', 'mcp', 'rest', 'jsonrpc'] as const;
export type SurfaceName = (typeof SURFACE_NAMES)[number];

/** How long a request may take to arrive in full, by default. */
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 30;

/** Settings for the service's Postgres pool: a connection URL, or postgres.js options with an optional `url`. */
export type DatabaseSettings = string | (postgres.Options<Record<string, postgres.PostgresType>> & { url?: string });

/**
 * The token check's settings, less the two the host sets itself: the
 * audience (the MCP endpoint's address, from `publicBaseUrl`) and the mode
 * (the service's `mode`).
 */
export type ServiceTokenCheckSettings = Omit<TokenCheckSettings, 'audience' | 'mode'>;

/** Settings only the GraphQL surface reads. */
export interface GraphqlSettings {
  /** Registered documents, by ID. Outside development mode only these run. */
  registeredDocuments?: Readonly<Record<string, string>>;
}

/** Settings only the Connect surface reads. */
export interface ConnectSettings {
  /**
   * The service descriptor `buf generate` wrote from the service's protobuf
   * contract (connect-surface's `connect-surface-contract`), such as
   * `MediaWishlistService` from `gen/media_wishlist_pb.js`. Required while
   * Connect is on.
   */
  service?: ConnectSurfaceOptions['service'];
}

export interface ServiceSettings {
  /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. */
  serviceName: string;
  /**
   * The one mode the whole service runs in, handed to the token check and
   * to every surface. Exactly `'development'` or `'test'`; anything else, or
   * nothing, is production. The host never reads the environment for it.
   */
  mode?: string;
  /** The service's `schema.graphql` and the framework's `framework.graphql`. */
  schemaFiles: readonly string[];
  /** One handler per query and mutation in the schema, keyed by operation name. */
  handlers: Readonly<Record<string, Handler>>;
  /** How to reach Postgres, as the service's own login: one that owns no tables. */
  database: DatabaseSettings;
  /** Which database schemas the startup wall check covers. Every non-system schema by default. */
  databaseSchemas?: readonly string[];
  /** Handed to jwt-tenant-auth's `createTokenCheck` with the audience and mode added: the trusted issuers. */
  tokenCheck: ServiceTokenCheckSettings;
  /**
   * Where callers reach the service: an origin with no path, such as
   * `https://wishlist.example.org`. https; plain http only to a loopback
   * address, and only in development or test mode. The MCP endpoint's
   * address, `<publicBaseUrl>/mcp`, is the service's one audience, and the
   * login discovery document names it as the resource.
   */
  publicBaseUrl: string;
  /** Switch a surface off with `false`. Every surface is on when left out. */
  surfaces?: Readonly<Partial<Record<SurfaceName, boolean>>>;
  graphql?: GraphqlSettings;
  connect?: ConnectSettings;
  /** The largest request body any surface accepts, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  /**
   * How long a request may take to arrive in full, in seconds: a request
   * whose body hasn't arrived by then is dropped. A positive, finite number
   * (fractions allowed); 30 by default.
   */
  requestTimeoutSeconds?: number;
  /**
   * The port `startService` serves HTTP/1.1 on. Left out, it serves none.
   * 0 takes any free port.
   */
  http1Port?: number;
  /**
   * The port `startService` serves HTTP/2 on: cleartext, by prior knowledge
   * only (no TLS, no HTTP/1.1, no Upgrade), which is what native gRPC and a
   * platform that speaks HTTP/2 to its containers need. Left out, it serves
   * none. Never the same port as `http1Port`. 0 takes any free port.
   */
  http2Port?: number;
  /** The address `startService` listens on. Every address by default, as Node does. */
  listenHost?: string;
  logger?: Logger;
}

export interface ReadSettings {
  serviceName: string;
  mode: RunMode;
  surfacesOn: ReadonlySet<SurfaceName>;
  /** The origin callers use, without a trailing slash. */
  publicOrigin: string;
  /** The service's one audience: the MCP endpoint's address. */
  audience: string;
  maxRequestBodySize: number;
  requestTimeoutSeconds: number;
  /** The ports as given: undefined for a listener that is off. */
  http1Port: number | undefined;
  http2Port: number | undefined;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function readPublicOrigin(given: unknown, mode: RunMode, problems: string[]): string {
  if (typeof given !== 'string') {
    problems.push('publicBaseUrl must be the URL callers reach the service at, such as https://wishlist.example.org');
    return '';
  }
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    problems.push(`publicBaseUrl is not a URL: ${JSON.stringify(given)}`);
    return '';
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && mode !== 'production')) {
    problems.push('publicBaseUrl must use https (http only on loopback, in development or test mode)');
  }
  if (url.username || url.password) problems.push('publicBaseUrl must not carry a user name or password');
  // Every surface is routed at the root of the origin, so a path here would
  // name endpoints the router doesn't serve.
  if (url.pathname !== '/' || url.search || url.hash || given.includes('?') || given.includes('#')) {
    problems.push('publicBaseUrl must be an origin with no path, query or fragment');
  }
  return url.origin;
}

/** Settings the host sets itself, or that are set once for the whole service, refused where they no longer belong. */
function misplacedSettings(settings: ServiceSettings, problems: string[]): void {
  const tokenCheck = settings.tokenCheck as unknown as Record<string, unknown>;
  if (tokenCheck !== null && typeof tokenCheck === 'object') {
    if ('audience' in tokenCheck) {
      problems.push(`tokenCheck.audience is not a setting: the audience is the MCP endpoint's address, <publicBaseUrl>${MCP_PATH}`);
    }
    if ('mode' in tokenCheck) problems.push('tokenCheck.mode is not a setting: set mode once, at the top of the settings');
    if ('tenantHeader' in tokenCheck) problems.push('tokenCheck.tenantHeader is not a setting: the tenant is always named in the Tenant-Id header');
  }
  const graphql = settings.graphql as unknown as Record<string, unknown> | undefined;
  if (graphql !== null && typeof graphql === 'object' && 'mode' in graphql) {
    problems.push('graphql.mode is not a setting: set mode once, at the top of the settings');
  }
}

/** A port setting: undefined, or a whole number from 0 (any free port) to 65535. */
function readPort(name: string, given: unknown, problems: string[]): number | undefined {
  if (given === undefined) return undefined;
  if (!Number.isInteger(given) || (given as number) < 0 || (given as number) > 65535) {
    problems.push(`${name} must be a port number from 0 to 65535, or left out to switch that listener off`);
    return undefined;
  }
  return given as number;
}

/** Checks the plain-data settings. Returns what the host needs, or every problem found. */
export function readSettings(settings: ServiceSettings): { read: ReadSettings; problems: string[] } {
  const problems: string[] = [];
  if (settings === null || typeof settings !== 'object') {
    throw new TypeError('createService needs a settings object');
  }
  const serviceName = settings.serviceName;
  if (typeof serviceName !== 'string' || !/^[^\s:]+$/.test(serviceName)) {
    problems.push('serviceName must be a non-empty name with no spaces or colons');
  }
  // Fail closed: only the exact names give development or test.
  const mode = runModeOf(settings.mode);
  const publicOrigin = readPublicOrigin(settings.publicBaseUrl, mode, problems);

  const surfacesOn = new Set<SurfaceName>(SURFACE_NAMES);
  const switches = settings.surfaces ?? {};
  if (switches === null || typeof switches !== 'object' || Array.isArray(switches)) {
    problems.push(`surfaces must be an object from surface name to true or false; the names are ${SURFACE_NAMES.join(', ')}`);
  } else {
    for (const [name, on] of Object.entries(switches)) {
      if (!(SURFACE_NAMES as readonly string[]).includes(name)) {
        problems.push(`surfaces names an unknown surface ${JSON.stringify(name)}; the names are ${SURFACE_NAMES.join(', ')}`);
      } else if (on === false) {
        surfacesOn.delete(name as SurfaceName);
      } else if (on !== true && on !== undefined) {
        problems.push(`surfaces.${name} must be true or false`);
      }
    }
  }

  const maxRequestBodySize = settings.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(maxRequestBodySize)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const requestTimeoutSeconds = settings.requestTimeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;
  if (typeof requestTimeoutSeconds !== 'number' || !Number.isFinite(requestTimeoutSeconds) || requestTimeoutSeconds <= 0 || requestTimeoutSeconds > 3600) {
    problems.push('requestTimeoutSeconds must be a positive number of seconds, at most 3600 (one hour)');
  }
  const http1Port = readPort('http1Port', settings.http1Port, problems);
  const http2Port = readPort('http2Port', settings.http2Port, problems);
  if (http1Port !== undefined && http1Port !== 0 && http1Port === http2Port) {
    problems.push(`http1Port and http2Port are both ${http1Port}: HTTP/1.1 and HTTP/2 are served on two ports, never one`);
  }
  if (settings.listenHost !== undefined && (typeof settings.listenHost !== 'string' || settings.listenHost === '')) {
    problems.push('listenHost must be the address to listen on, such as 127.0.0.1, or left out for every address');
  }
  if (settings.tokenCheck === null || typeof settings.tokenCheck !== 'object') {
    problems.push('tokenCheck must be the token check settings: trustedIssuers');
  }
  misplacedSettings(settings, problems);
  if (surfacesOn.has('connect')) {
    const service = (settings.connect as ConnectSettings | undefined)?.service as { kind?: unknown; typeName?: unknown } | undefined;
    if (service === null || typeof service !== 'object' || service.kind !== 'service' || typeof service.typeName !== 'string') {
      problems.push(
        'connect.service must be the service descriptor buf generate wrote from the contract connect-surface-contract writes (see the README), or switch Connect off with surfaces: { connect: false }',
      );
    }
  }
  if ('authenticate' in settings) {
    problems.push('authenticate is not a setting: the host builds the token check from tokenCheck');
  }
  const audience = publicOrigin ? `${publicOrigin}${MCP_PATH}` : '';
  return { read: { serviceName, mode, surfacesOn, publicOrigin, audience, maxRequestBodySize, requestTimeoutSeconds, http1Port, http2Port }, problems };
}
