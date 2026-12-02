import http from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import postgres from 'postgres';
import { createCommandRunner, loadTypeDefs, type Logger } from 'graphql-command-runner';
import { connectionIsClosing, createGraphqlSurface } from 'graphql-surface';
import { createTokenCheck } from 'jwt-tenant-auth';
import { loginDiscovery } from './login-discovery.ts';
import { createRouter, type Mount } from './router.ts';
import { BUILT_SURFACES, readSettings, type DatabaseSettings, type ServiceSettings } from './settings.ts';

/** The default for `requestTimeoutSeconds`, in ms: a request whose body hasn't fully arrived by then is dropped (Node's default is 300 s). */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The Node server's options. Node's defaults leave some of these open, or
 * let a process-wide flag change them; each is set here so the service
 * doesn't depend on either.
 */
export const SERVER_OPTIONS = {
  requestTimeout: REQUEST_TIMEOUT_MS,
  // Node's default is the smaller of 60 s and requestTimeout. Every header a
  // caller sends fits in one packet; a connection that trickles them in only
  // holds a socket open, before any token is checked.
  headersTimeout: 10_000,
  // How often Node looks for connections past those two timeouts. Its default
  // of 30 s lets a request outlive requestTimeout by up to 30 s more.
  connectionsCheckingInterval: 1_000,
  // Node's default, stated: an idle kept-alive connection is closed after 5 s.
  keepAliveTimeout: 5_000,
  // Node's default, stated, so --max-http-header-size can't raise it: 16 KiB
  // of request line and headers, then 431.
  maxHeaderSize: 16 * 1024,
  // Node's default, stated, so --insecure-http-parser can't turn on lenient parsing.
  insecureHTTPParser: false,
  // maxRequestsPerSocket stays unlimited: a connection without a valid token
  // ends at its first refusal, so only callers with one keep a connection
  // going. server.maxConnections stays unset; that cap belongs in front of
  // the service.
} as const satisfies http.ServerOptions;

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

/** The settings were plain data that can't be served. */
export class ServiceSettingsError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`The service can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'ServiceSettingsError';
    this.problems = problems;
  }
}

function connect(database: DatabaseSettings): postgres.Sql {
  const quiet = { onnotice: () => {} };
  if (typeof database === 'string') return postgres(database, quiet);
  const { url, ...options } = database;
  return url ? postgres(url, { ...quiet, ...options }) : postgres({ ...quiet, ...options });
}

/**
 * Answers a request Node's parser refused (malformed, headers too large,
 * timed out) with a bare status and nothing else, and logs why. Never the
 * raw packet: it can hold a token.
 */
function answerClientError(error: Error & { code?: string }, socket: Duplex, logger: Logger): void {
  // A connection that has refused a request is no longer parsed, so the
  // parser's complaint when the client closes mid-request means nothing,
  // and must not let a token-less caller write log lines.
  if (connectionIsClosing(socket as Socket)) {
    socket.destroy();
    return;
  }
  if (error.code !== 'ECONNRESET') logger.warn('refused a malformed request', { code: error.code, message: error.message });
  const inFlight = (socket as { _httpMessage?: unknown })._httpMessage;
  if (error.code === 'ECONNRESET' || !socket.writable || inFlight) {
    socket.destroy();
    return;
  }
  const status =
    error.code === 'HPE_HEADER_OVERFLOW'
      ? '431 Request Header Fields Too Large'
      : error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
        ? '408 Request Timeout'
        : '400 Bad Request';
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Prepares a service and returns its HTTP server, not yet listening. It
 * rejects, and nothing listens, when the settings can't be served, when the
 * handlers and operations don't match one to one (or anything else the
 * command runner refuses), or when the database login could see past the
 * tenant wall. Closing the server ends the database pool.
 */
export async function createService(settings: ServiceSettings): Promise<http.Server> {
  const { read, problems } = readSettings(settings);
  const logger = settings.logger ?? consoleLogger;
  if (problems.length) throw new ServiceSettingsError(problems);

  // One mode and one audience for the whole service, set here and nowhere
  // else. Throws a TypeError for token check settings that can't work, such
  // as a plain-http issuer outside development and test.
  const tokenCheck = createTokenCheck({ ...settings.tokenCheck, audience: read.audience, mode: read.mode });
  const typeDefs = await loadTypeDefs(settings.schemaFiles);

  // The runner is built whichever surfaces are off, so a handler mismatch or
  // a reserved argument name always stops the service.
  const sql = connect(settings.database);
  const mounts: Mount[] = [];
  try {
    const runner = await createCommandRunner({
      typeDefs,
      handlers: settings.handlers,
      sql,
      serviceName: read.serviceName,
      logger,
      ...(settings.databaseSchemas ? { wallCheck: { schemas: settings.databaseSchemas } } : {}),
    });
    if (read.surfacesOn.has('graphql')) {
      mounts.push(
        createGraphqlSurface({
          runner,
          authenticate: tokenCheck.authenticate,
          mode: read.mode,
          ...(settings.graphql?.registeredDocuments !== undefined ? { registeredDocuments: settings.graphql.registeredDocuments } : {}),
          maxRequestBodySize: read.maxRequestBodySize,
          logger,
        }),
      );
    }
  } catch (error) {
    await sql.end({ timeout: 5 });
    throw error;
  }

  const notBuilt = [...read.surfacesOn].filter((name) => !BUILT_SURFACES.includes(name));
  if (notBuilt.length) {
    logger.warn(`surfaces switched on but not built yet, so not served: ${notBuilt.join(', ')}`);
  }

  const discovery = read.surfacesOn.has('mcp')
    ? loginDiscovery({ publicOrigin: read.publicOrigin, trustedIssuers: tokenCheck.trustedIssuers, serviceName: read.serviceName })
    : null;
  const route = createRouter({ mounts, discovery, authenticate: tokenCheck.authenticate, logger });

  // Node refuses a headersTimeout longer than requestTimeout, and checks for
  // overdue connections no less often than the request timeout.
  const requestTimeout = Math.max(1, Math.round(read.requestTimeoutSeconds * 1000));
  const server = http.createServer(
    {
      ...SERVER_OPTIONS,
      requestTimeout,
      headersTimeout: Math.min(SERVER_OPTIONS.headersTimeout, requestTimeout),
      connectionsCheckingInterval: Math.min(SERVER_OPTIONS.connectionsCheckingInterval, requestTimeout),
    },
    route,
  );
  // With a listener here Node no longer answers `100 Continue` by itself. The
  // request is routed like any other, and only a surface that has checked
  // the token tells the caller to go on.
  server.on('checkContinue', route);
  server.on('clientError', (error, socket) => answerClientError(error as Error & { code?: string }, socket, logger));
  server.once('close', () => {
    void sql.end({ timeout: 5 });
  });
  return server;
}
