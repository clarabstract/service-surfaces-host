import http from 'node:http';
import type { Duplex } from 'node:stream';
import postgres from 'postgres';
import { consoleLogger, createCommandRunner, loadTypeDefs, type Logger } from 'graphql-command-runner';
import { createConnectSurface } from 'connect-surface';
import { createGraphqlSurface } from 'graphql-surface';
import { createJsonRpcSurface } from 'jsonrpc-surface';
import { createTokenCheck } from 'jwt-tenant-auth';
import { createMcpSurface } from 'mcp-tools-surface';
import { createRestSurface, PATH_PREFIX as REST_PATH_PREFIX } from 'rest-surface';
import { loginDiscovery } from './login-discovery.ts';
import { createRouter, type Mount } from './router.ts';
import { readSettings, type DatabaseSettings, type ServiceSettings } from './settings.ts';

/**
 * The Node server's options. Node's defaults leave some of these open, or
 * let a process-wide flag change them; each is set here so the service
 * doesn't depend on either.
 */
export const SERVER_OPTIONS = {
  // Node's default is the smaller of 60 s and requestTimeout (which createService sets from the settings). Every header a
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
 * command runner refuses), when the database login could see past the
 * tenant wall, or when a switched-on surface refuses its options. Closing the
 * server ends the database pool.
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

  // Served, and pointed at by the MCP surface's challenges, only while MCP is on.
  const discovery = read.surfacesOn.has('mcp')
    ? loginDiscovery({ publicOrigin: read.publicOrigin, trustedIssuers: tokenCheck.trustedIssuers, serviceName: read.serviceName })
    : null;

  // The runner is built whichever surfaces are off, so a handler mismatch or
  // a reserved argument name always stops the service. Each surface gets the
  // same runner, token check, body limit and logger; nothing per surface
  // comes from the service author but the Connect descriptor.
  const sql = connect(settings.database);
  const mounts: Mount[] = [];
  let route: ReturnType<typeof createRouter>;
  const authenticate = tokenCheck.authenticate;
  const maxRequestBodySize = read.maxRequestBodySize;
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
          authenticate,
          mode: read.mode,
          ...(settings.graphql?.registeredDocuments !== undefined ? { registeredDocuments: settings.graphql.registeredDocuments } : {}),
          maxRequestBodySize,
          logger,
        }),
      );
    }
    if (read.surfacesOn.has('connect')) {
      // readSettings has refused a missing descriptor already.
      const surface = createConnectSurface({ runner, authenticate, service: settings.connect!.service!, maxRequestBodySize, logger });
      mounts.push({ path: surface.pathPrefix, prefix: true, handle: surface.handle });
    }
    if (discovery) {
      mounts.push(
        createMcpSurface({ runner, tokenCheck, serviceName: read.serviceName, resourceMetadataUrl: discovery.url, maxRequestBodySize, logger }),
      );
    }
    if (read.surfacesOn.has('rest')) {
      // The whole prefix, not each route: the REST surface checks the token
      // before it looks a route up, so an unknown /api/ path is refused
      // exactly like a known one.
      const surface = createRestSurface({ runner, authenticate, serviceName: read.serviceName, maxRequestBodySize, logger });
      mounts.push({ path: REST_PATH_PREFIX, prefix: true, handle: surface.handle });
    }
    if (read.surfacesOn.has('jsonrpc')) {
      const surface = createJsonRpcSurface({ runner, authenticate, maxRequestBodySize, logger });
      for (const path of surface.paths) mounts.push({ path, handle: surface.handle });
    }
    route = createRouter({ mounts, discovery, authenticate, logger });
  } catch (error) {
    await sql.end({ timeout: 5 });
    throw error;
  }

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
