// A database URL, parsed once by the host. The driver has a parser of its own
// that takes more than one host, falls back to the environment and reads
// files a parameter names, so it is only ever given what is read here.
import net from 'node:net';
import tls from 'node:tls';
import type postgres from 'postgres';
import type { Problems } from './errors.ts';

const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'] as const;
type SslMode = (typeof SSL_MODES)[number];
const CHANNEL_BINDINGS = ['disable', 'prefer', 'require'] as const;
type ChannelBinding = (typeof CHANNEL_BINDINGS)[number];
const PARAMETERS: readonly string[] = ['sslmode', 'channel_binding', 'application_name'];

/** The most connections the operations' pool opens. */
export const MAX_POOL_CONNECTIONS = 10;
const CONNECT_TIMEOUT_SECONDS = 30;

export interface DatabaseAddress {
  /** One host name or IP address, an IPv6 one without its brackets. */
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly sslmode: SslMode;
  readonly channelBinding?: ChannelBinding;
  readonly applicationName?: string;
}

/** Whether a host is a loopback IP address: a name such as `localhost` isn't, since something else resolves it. */
export function isLoopbackAddress(host: string): boolean {
  return (net.isIPv4(host) && host.startsWith('127.')) || host === '::1';
}

function decoded(text: string): string | undefined {
  try {
    const value = decodeURIComponent(text);
    // A NUL would end the value early in the message that starts a connection.
    return value.includes('\0') ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Reads the setting `name`. Gives undefined, with every problem added, for a URL that can't be used. */
export function readDatabaseUrl(name: string, given: unknown, production: boolean, problems: Problems): DatabaseAddress | undefined {
  const before = problems.found.length;
  if (given === undefined || (typeof given === 'string' && given.trim() === '')) {
    problems.add(name, 'is missing: give the postgres:// URL of the database');
    return undefined;
  }
  if (typeof given !== 'string' || !/^\s*postgres(?:ql)?:\/\//i.test(given) || !URL.canParse(given)) {
    // Several hosts with ports of their own don't parse either.
    problems.add(name, 'must be one postgres:// or postgresql:// URL, naming one host, with any special character in its user name and password percent-encoded');
    return undefined;
  }
  const url = new URL(given);

  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (host.includes(',') || /%2c/i.test(host)) problems.add(name, 'must name one host, not several');
  else if (!net.isIP(host) && !/^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_.])?$/i.test(host)) problems.add(name, 'must name its host, as a host name or an IP address');
  const port = url.port === '' ? 5432 : Number(url.port);
  if (port === 0) problems.add(name, 'must not name port 0');

  const user = decoded(url.username);
  const password = decoded(url.password);
  const path = decoded(url.pathname.slice(1));
  if (user === undefined || password === undefined || path === undefined) {
    problems.add(name, 'has a malformed percent-encoding in its user name, password or database');
  } else if (user === '') problems.add(name, 'must name the login to use');
  if (url.hash !== '' || given.includes('#')) problems.add(name, "must have no fragment: percent-encode a '#' as %23");

  for (const parameter of new Set(url.searchParams.keys())) {
    if (PARAMETERS.includes(parameter)) continue;
    // Its name isn't repeated: a password with a raw '?' in it would end up here.
    problems.add(name, `may have no query parameter but ${PARAMETERS.join(', ')}`);
    break;
  }
  const sslmodes = url.searchParams.getAll('sslmode');
  const sslmode = sslmodes[0] as SslMode;
  const loopback = isLoopbackAddress(host);
  if (sslmodes.length !== 1) problems.add(name, 'must give sslmode exactly once');
  else if (production && !loopback && sslmode !== 'verify-full') {
    problems.add(name, 'must say sslmode=verify-full in production, unless its host is a loopback IP address');
  } else if (!SSL_MODES.includes(sslmode)) problems.add(name, `must give one of these as sslmode: ${SSL_MODES.join(', ')}`);

  const [binding, ...moreBindings] = url.searchParams.getAll('channel_binding');
  if (moreBindings.length || (binding !== undefined && !(CHANNEL_BINDINGS as readonly string[]).includes(binding))) {
    problems.add(name, `may give channel_binding once, as one of ${CHANNEL_BINDINGS.join(', ')}`);
  }
  const [applicationName, ...moreNames] = url.searchParams.getAll('application_name');
  if (moreNames.length || applicationName?.includes('\0')) problems.add(name, 'may give application_name once');

  if (problems.found.length > before) return undefined;
  return {
    host,
    port,
    user: user!,
    password: password!,
    // As Postgres's own clients do: the database named after the login.
    database: path === '' ? user! : path!,
    sslmode,
    ...(binding !== undefined ? { channelBinding: binding as ChannelBinding } : {}),
    ...(applicationName ? { applicationName } : {}),
  };
}

/** The driver's settings for the operations' pool. Every one the driver would otherwise take from a `PG…` variable is given, mostly as its own default. */
export function poolOptions(address: DatabaseAddress, defaultName: string): postgres.Options<Record<string, postgres.PostgresType>> {
  const { sslmode } = address;
  const verified = sslmode === 'verify-full' || sslmode === 'verify-ca';
  return {
    host: address.host,
    port: address.port,
    user: address.user,
    // A function, because the driver takes an empty password as none given and looks for one elsewhere.
    password: () => address.password,
    database: address.database,
    // The authorities bundled with Node, whatever Node's flags and variables add to or take from its defaults.
    ssl: sslmode === 'disable' ? false : verified ? { ca: [...tls.rootCertificates], rejectUnauthorized: true } : sslmode,
    channel_binding: address.channelBinding ?? 'prefer',
    connection: { application_name: address.applicationName ?? defaultName },
    max: MAX_POOL_CONNECTIONS,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    // A pooler may give each transaction another server connection, where a statement prepared earlier isn't known.
    prepare: false,
    debug: false,
    min: 0,
    sslnegotiation: null,
    // The driver has no value that means any server. A login that reads by default is still let in.
    target_session_attrs: 'primary',
    idle_timeout: null,
    // Seconds, drawn for each connection so that they don't all end at once.
    max_lifetime: () => 60 * (30 + Math.random() * 30),
    queue_timeout: 0,
    query_timeout: 0,
    cancel_timeout: 5,
    max_pipeline: 100,
    scheduler: true,
    keep_alive: 60,
    fetch_types: true,
    infer: false,
    publications: 'alltables',
    slot: null,
    // Seconds before each new try to connect: up to 20, spread out.
    backoff: (retries: number) => (0.5 + Math.random() / 2) * Math.min(3 ** retries / 100, 20),
    // Database notices are dropped: they can quote stored values.
    onnotice: () => {},
  } as unknown as postgres.Options<Record<string, postgres.PostgresType>>;
}

/**
 * Whether Node, left to its defaults, trusts the authorities bundled with it
 * and no others. `NODE_EXTRA_CA_CERTS` and `--use-system-ca`, among others,
 * add to them. With `--use-openssl-ca` it trusts OpenSSL's own store instead,
 * and gives an empty list: hence the same authorities, not merely no others.
 */
export function trustsBundledAuthoritiesOnly(): boolean {
  // The two lists can write the same certificate with different line breaks.
  const encoded = (text: string) => text.replace(/-----[A-Z ]+-----|\s/g, '');
  const bundled = new Set(tls.rootCertificates.map(encoded));
  const trusted = new Set(tls.getCACertificates('default').map(encoded));
  return trusted.size === bundled.size && [...trusted].every((text) => bundled.has(text));
}

/** The address as a URL written afresh, for the runner, which takes its direct connection as one. */
export function urlOf(address: DatabaseAddress, defaultName: string): string {
  const host = net.isIPv6(address.host) ? `[${address.host}]` : address.host;
  const query = new URLSearchParams({
    sslmode: address.sslmode,
    channel_binding: address.channelBinding ?? 'prefer',
    application_name: address.applicationName ?? defaultName,
  });
  const [user, password, database] = [address.user, address.password, address.database].map((part) =>
    // A raw quote would end the URL early for what cleans the log.
    encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`),
  );
  return `postgres://${user}:${password}@${host}:${address.port}/${database}?${query}`;
}
