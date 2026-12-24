// The settings `startService` is given, checked. They may come from JSON, so
// types are checked too. No message holds a value.
import { signInProblems, type SignInApp } from 'admin-ui-surface';
import { createTokenCheck, type FailureLogger, type TokenCheck, type TrustedIssuer } from 'jwt-tenant-auth';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, isBodySizeLimit } from 'node-http-refusal';
import { isLoopbackAddress, readDatabaseUrl, trustsBundledAuthoritiesOnly, type DatabaseAddress } from './database-url.ts';
import { isObject, type Problems } from './errors.ts';
import { AUDIENCE_PATH } from './login-discovery.ts';
import type { ServiceSettings } from './types.ts';

export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 30;
const MAX_REQUEST_TIMEOUT_SECONDS = 3600;

export type Mode = 'development' | 'test' | 'production';

/** Only the exact names give development or test mode: anything else is production. */
export function modeOf(given: unknown): Mode {
  return given === 'development' || given === 'test' ? given : 'production';
}

export interface ReadSettings {
  readonly mode: Mode;
  readonly database: DatabaseAddress;
  readonly directDatabase: DatabaseAddress;
  readonly publicOrigin: string;
  readonly tokenCheck: TokenCheck;
  readonly http1Port: number | undefined;
  readonly http2Port: number | undefined;
  readonly maxRequestBodyBytes: number;
  readonly requestTimeoutMs: number;
  readonly logger: FailureLogger | undefined;
}

function readPublicOrigin(given: unknown, mode: Mode, problems: Problems): string | undefined {
  const name = 'publicAddress';
  if (given === undefined) {
    problems.add(name, 'is missing: give the address callers reach the service at, such as https://wishlist.example.org');
    return undefined;
  }
  // The URL parser forgives a good deal, so the text itself is held to the form: a scheme, a host and an optional port and `/`.
  if (typeof given !== 'string' || !/^https?:\/\/[^\s/\\?#@]+\/?$/i.test(given) || !URL.canParse(given)) {
    problems.add(name, 'must be an https origin, with no path, query, fragment or credentials');
    return undefined;
  }
  const url = new URL(given);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (url.protocol !== 'https:' && (mode === 'production' || !(host === 'localhost' || isLoopbackAddress(host)))) {
    problems.add(name, 'must use https: http is only for localhost or a loopback IP address, in development or test mode');
    return undefined;
  }
  return url.origin;
}

/** The token check, which alone knows its rules. What it throws can quote a value, so only which issuer it refused is said. */
function readTokenCheck(given: unknown, audience: string, mode: Mode, problems: Problems): TokenCheck | undefined {
  const name = 'trustedIssuers';
  if (given === undefined) problems.add(name, 'is missing: list at least one issuer');
  else if (!Array.isArray(given) || given.length === 0) problems.add(name, 'must be a list of at least one issuer');
  else {
    const setUp = (trustedIssuers: readonly TrustedIssuer[]) => {
      try {
        return createTokenCheck({ audience, trustedIssuers, mode });
      } catch {
        return undefined;
      }
    };
    const tokenCheck = setUp(given as TrustedIssuer[]);
    if (tokenCheck) return tokenCheck;
    const refused = [...(given as TrustedIssuer[]).keys()].filter((i) => !setUp([given[i] as TrustedIssuer]));
    for (const i of refused) {
      problems.add(
        name,
        `has an entry the token check refuses, at index ${i}: each needs issuer and keysUrl, both https URLs on one origin (http only on a loopback IP address, in development or test mode), and claims, with provider "auth0" and a namespace URL of your own that ends in /`,
      );
    }
    if (refused.length === 0) problems.add(name, 'lists an issuer twice');
  }
  return undefined;
}

function readPort(name: string, given: unknown, problems: Problems): number | undefined {
  if (given === undefined) return undefined;
  if (Number.isInteger(given) && (given as number) >= 0 && (given as number) <= 65535) return given as number;
  problems.add(name, 'must be a whole number from 0 to 65535, or left out');
  return undefined;
}

/** Reads the settings, adding every problem. The result is whole only if there was none. */
export function readSettings(given: ServiceSettings, problems: Problems): ReadSettings {
  const settings = (given !== null && typeof given === 'object' ? given : {}) as { readonly [S in keyof ServiceSettings]?: unknown };
  const mode = modeOf(settings.mode);
  const production = mode === 'production';
  const database = readDatabaseUrl('databaseUrl', settings.databaseUrl, production, problems);
  const directDatabase = readDatabaseUrl('directDatabaseUrl', settings.directDatabaseUrl, production, problems);
  // The runner opens the direct connection from a URL, so its certificate is checked by Node's defaults, which can be
  // changed for the whole process. The contract says Node's bundled authorities, so with any others it doesn't start.
  if (production && directDatabase && !isLoopbackAddress(directDatabase.host)) {
    if (process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
      problems.add('directDatabaseUrl', "can't be checked against its server's certificate while NODE_TLS_REJECT_UNAUTHORIZED is 0");
    } else if (!trustsBundledAuthoritiesOnly()) {
      problems.add(
        'directDatabaseUrl',
        "can't be held to Node's bundled certificate authorities while Node is told to trust others, as by NODE_EXTRA_CA_CERTS, NODE_USE_SYSTEM_CA, --use-system-ca or --use-openssl-ca",
      );
    }
  }
  const publicOrigin = readPublicOrigin(settings.publicAddress, mode, problems);
  // With no usable address the issuers are still checked, for a stand-in audience, so that every problem is named.
  const tokenCheck = readTokenCheck(settings.trustedIssuers, (publicOrigin ?? 'https://unknown.invalid') + AUDIENCE_PATH, mode, problems);

  const http1Port = readPort('http1Port', settings.http1Port, problems);
  const http2Port = readPort('http2Port', settings.http2Port, problems);
  if (settings.http1Port === undefined && settings.http2Port === undefined) {
    problems.add('http1Port', 'and http2Port are both missing: the service needs one of them, or both');
  } else if (http1Port !== undefined && http1Port !== 0 && http1Port === http2Port) {
    problems.add('http2Port', 'must differ from http1Port');
  }

  const maxRequestBodyBytes = settings.maxRequestBodyBytes === undefined ? DEFAULT_MAX_REQUEST_BODY_SIZE : settings.maxRequestBodyBytes;
  if (!isBodySizeLimit(maxRequestBodyBytes)) problems.add('maxRequestBodyBytes', 'must be a whole number, at least 1');
  const seconds = settings.requestTimeoutSeconds === undefined ? DEFAULT_REQUEST_TIMEOUT_SECONDS : settings.requestTimeoutSeconds;
  if (typeof seconds !== 'number' || !(seconds > 0 && seconds <= MAX_REQUEST_TIMEOUT_SECONDS)) {
    problems.add('requestTimeoutSeconds', `must be a number more than 0 and at most ${MAX_REQUEST_TIMEOUT_SECONDS}`);
  }
  const logger = settings.logger as Partial<FailureLogger> | null | undefined;
  if (logger !== undefined && (typeof logger?.error !== 'function' || typeof logger.warn !== 'function')) {
    problems.add('logger', 'must have the functions error and warn');
  }

  return {
    mode,
    database: database!,
    directDatabase: directDatabase!,
    publicOrigin: publicOrigin!,
    tokenCheck: tokenCheck!,
    http1Port,
    http2Port,
    maxRequestBodyBytes: maxRequestBodyBytes as number,
    requestTimeoutMs: Math.max(1, Math.round((seconds as number) * 1000)),
    logger: logger as FailureLogger | undefined,
  };
}

/**
 * Reads the admin UI's sign-in app, adding every problem. Only for a service
 * whose admin UI is on: otherwise the setting isn't looked at. The rules are
 * admin-ui-surface's.
 */
export function readSignInApp(given: ServiceSettings, problems: Problems): SignInApp | undefined {
  const settings = (isObject(given) ? given : {}) as { readonly [S in keyof ServiceSettings]?: unknown };
  const mode = modeOf(settings.mode);
  const app = settings.signInApp;
  if (app === undefined) {
    if (mode === 'production') problems.add('signInApp', 'is missing: in production the admin UI needs an app to sign in with. Give one, or switch the admin UI off with adminUi: false');
    return undefined;
  }
  if (!isObject(app)) {
    problems.add('signInApp', "must be an object with the app's issuer and clientId");
    return undefined;
  }
  const { issuer, clientId } = app as SignInApp;
  // As written, which is how the token check gives them. A list it refuses has a problem of its own.
  const trustedIssuers = Array.isArray(settings.trustedIssuers) ? settings.trustedIssuers.map((trusted: Partial<TrustedIssuer> | null) => trusted?.issuer as string) : [];
  const found = signInProblems({ mode, signInApp: { issuer, clientId }, trustedIssuers });
  problems.found.push(...found.map(({ object, message }) => ({ name: object, message })));
  return { issuer, clientId };
}
