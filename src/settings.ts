import type postgres from 'postgres';
import type { Handler, Logger } from 'graphql-command-runner';
import type { Mode } from 'graphql-surface';
import type { TokenCheckSettings } from 'jwt-tenant-auth';

/** The five surfaces a service serves by default. */
export const SURFACE_NAMES = ['graphql', 'connect', 'mcp', 'rest', 'jsonrpc'] as const;
export type SurfaceName = (typeof SURFACE_NAMES)[number];

/** The surfaces this version of the host can mount. The others answer 404 even when switched on. */
export const BUILT_SURFACES: readonly SurfaceName[] = ['graphql'];

export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

/** Settings for the service's Postgres pool: a connection URL, or postgres.js options with an optional `url`. */
export type DatabaseSettings = string | (postgres.Options<Record<string, postgres.PostgresType>> & { url?: string });

/** Settings only the GraphQL surface reads. */
export interface GraphqlSettings {
  /** `production` (the default) runs only registered documents; `development` runs any document. */
  mode?: Mode;
  /** Registered documents, by ID. */
  registeredDocuments?: Readonly<Record<string, string>>;
}

export interface ServiceSettings {
  /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. */
  serviceName: string;
  /** The service's `schema.graphql` and the framework's `framework.graphql`. */
  schemaFiles: readonly string[];
  /** One handler per query and mutation in the schema, keyed by operation name. */
  handlers: Readonly<Record<string, Handler>>;
  /** How to reach Postgres, as the service's own login: one that owns no tables. */
  database: DatabaseSettings;
  /** Which database schemas the startup wall check covers. Every non-system schema by default. */
  databaseSchemas?: readonly string[];
  /** Handed to jwt-tenant-auth's `createTokenCheck`: audience, trusted issuers, tenant header. */
  tokenCheck: TokenCheckSettings;
  /**
   * Where callers reach the service: an origin with no path, such as
   * `https://wishlist.example.org`. https, or http on loopback only. The
   * login discovery document names `<publicBaseUrl>/mcp` as the resource.
   */
  publicBaseUrl: string;
  /** Switch a surface off with `false`. Every surface is on when left out. */
  surfaces?: Readonly<Partial<Record<SurfaceName, boolean>>>;
  graphql?: GraphqlSettings;
  /** The largest request body any surface accepts, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface ReadSettings {
  serviceName: string;
  surfacesOn: ReadonlySet<SurfaceName>;
  /** The origin callers use, without a trailing slash. */
  publicOrigin: string;
  maxRequestBodySize: number;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function readPublicOrigin(given: unknown, problems: string[]): string {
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
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    problems.push('publicBaseUrl must use https (http only on loopback)');
  }
  if (url.username || url.password) problems.push('publicBaseUrl must not carry a user name or password');
  // Every surface is routed at the root of the origin, so a path here would
  // name endpoints the router doesn't serve.
  if (url.pathname !== '/' || url.search || url.hash || given.includes('?') || given.includes('#')) {
    problems.push('publicBaseUrl must be an origin with no path, query or fragment');
  }
  return url.origin;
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
  const publicOrigin = readPublicOrigin(settings.publicBaseUrl, problems);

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
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 1) {
    problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  }
  if (settings.tokenCheck === null || typeof settings.tokenCheck !== 'object') {
    problems.push('tokenCheck must be the token check settings: audience, trustedIssuers and optionally tenantHeader');
  }
  if ('authenticate' in settings) {
    problems.push('authenticate is not a setting: the host builds the token check from tokenCheck');
  }
  return { read: { serviceName, surfacesOn, publicOrigin, maxRequestBodySize }, problems };
}
