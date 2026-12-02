import http from 'node:http';
import type http2 from 'node:http2';
import type { Server } from 'node:net';
import type { Duplex } from 'node:stream';
import postgres from 'postgres';
import { consoleLogger, createCommandRunner, loadTypeDefs, type Logger } from 'graphql-command-runner';
import { createConnectSurface } from 'connect-surface';
import { createGraphqlSurface } from 'graphql-surface';
import { createJsonRpcSurface } from 'jsonrpc-surface';
import { createTokenCheck } from 'jwt-tenant-auth';
import { createMcpSurface } from 'mcp-tools-surface';
import { createRestSurface } from 'rest-surface';
import { createHttp2Listener, HTTP2_IDLE_SESSION_TIMEOUT_MS } from './http2-listener.ts';
import { loginDiscovery } from './login-discovery.ts';
import { createRouter, type Mount } from './router.ts';
import { readSettings, type DatabaseSettings, type ReadSettings, type ServiceSettings } from './settings.ts';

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

/** What both listeners share: the one router, over the one database pool. */
interface Prepared {
  route: ReturnType<typeof createRouter>;
  sql: postgres.Sql;
  logger: Logger;
  /** `requestTimeoutSeconds`, in milliseconds. */
  requestTimeout: number;
}

/**
 * Builds the token check, the runner, each switched-on surface and the
 * router, once, whatever will listen. `listenerProblems` adds what the
 * caller finds wrong with the port settings. It rejects, with any pool it
 * opened ended, for everything `createService` is documented to reject for.
 */
async function prepare(settings: ServiceSettings, listenerProblems: (read: ReadSettings) => string[]): Promise<Prepared> {
  const { read, problems } = readSettings(settings);
  const logger = settings.logger ?? consoleLogger;
  problems.push(...listenerProblems(read));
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
      mounts.push(createConnectSurface({ runner, authenticate, service: settings.connect!.service!, maxRequestBodySize, logger }));
    }
    if (discovery) {
      mounts.push(
        createMcpSurface({ runner, tokenCheck, serviceName: read.serviceName, resourceMetadataUrl: discovery.url, maxRequestBodySize, logger }),
      );
    }
    if (read.surfacesOn.has('rest')) {
      // By its prefix, /api/: the REST surface checks the token before it
      // looks a route up, so an unknown /api/ path is refused exactly like a
      // known one.
      mounts.push(createRestSurface({ runner, authenticate, serviceName: read.serviceName, maxRequestBodySize, logger }));
    }
    if (read.surfacesOn.has('jsonrpc')) {
      mounts.push(createJsonRpcSurface({ runner, authenticate, maxRequestBodySize, logger }));
    }
    route = createRouter({ mounts, discovery, authenticate, logger });
  } catch (error) {
    await sql.end({ timeout: 5 });
    throw error;
  }

  return { route, sql, logger, requestTimeout: Math.max(1, Math.round(read.requestTimeoutSeconds * 1000)) };
}

/** The HTTP/1.1 server for a prepared service, not yet listening. */
function createHttp1Server({ route, logger, requestTimeout }: Prepared): http.Server {
  // Node refuses a headersTimeout longer than requestTimeout, and checks for
  // overdue connections no less often than the request timeout.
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
  return server;
}

/**
 * Prepares a service and returns its HTTP/1.1 server, not yet listening, for
 * the caller to listen with; `startService` listens itself, and can serve
 * HTTP/2 as well. It rejects, and nothing listens, when the settings can't
 * be served, when the handlers and operations don't match one to one (or
 * anything else the command runner refuses), when the database login could
 * see past the tenant wall, or when a switched-on surface refuses its
 * options. Closing the server ends the database pool.
 */
export async function createService(settings: ServiceSettings): Promise<http.Server> {
  const prepared = await prepare(settings, (read) =>
    read.http1Port !== undefined || read.http2Port !== undefined || settings.listenHost !== undefined
      ? ["http1Port, http2Port and listenHost are startService's settings: createService returns the HTTP/1.1 server, and its caller listens"]
      : [],
  );
  const server = createHttp1Server(prepared);
  server.once('close', () => {
    void prepared.sql.end({ timeout: 5 });
  });
  return server;
}

/** A service that is listening. */
export interface RunningService {
  /** The HTTP/1.1 listener, or null without `http1Port`. Its `address()` has the port it took. */
  readonly http1: http.Server | null;
  /** The HTTP/2 listener, or null without `http2Port`. */
  readonly http2: http2.Http2Server | null;
  /**
   * Stops both listeners, lets the calls in flight finish, then ends the
   * database pool. A call still open one request timeout after this was
   * called is cut off: its HTTP/2 stream is reset, its HTTP/1.1 connection
   * destroyed. Calling it again gives the same promise.
   */
  close(): Promise<void>;
}

/**
 * Closes the HTTP/1.1 server, and destroys the connections still open
 * `afterMs` later. Node stops checking its request and headers timeouts once
 * a server is closing, so without this a client that never finishes its
 * request would hold the close for ever.
 */
function closeHttp1(server: http.Server, afterMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    const timer = setTimeout(() => server.closeAllConnections(), afterMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function listen(server: Server, port: number, host: string | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Prepares a service as `createService` does, and listens: HTTP/1.1 on
 * `http1Port`, HTTP/2 (cleartext, by prior knowledge) on `http2Port`, or
 * both, in this one process, with the same router and the same database
 * pool behind each. It rejects, and nothing is left listening, for
 * everything `createService` rejects for, when neither port is set, and when
 * either listener can't take its port.
 */
export async function startService(settings: ServiceSettings): Promise<RunningService> {
  const prepared = await prepare(settings, (read) =>
    read.http1Port === undefined && read.http2Port === undefined
      ? ['nothing would be served: set http1Port (HTTP/1.1), http2Port (HTTP/2), or both']
      : [],
  );
  const http1 = settings.http1Port === undefined ? null : createHttp1Server(prepared);
  const http2Listener =
    settings.http2Port === undefined
      ? null
      : createHttp2Listener(prepared.route, { requestTimeoutMs: prepared.requestTimeout, idleSessionTimeoutMs: HTTP2_IDLE_SESSION_TIMEOUT_MS, logger: prepared.logger });
  let closing: Promise<void> | undefined;
  // One close, whoever asks and however often: a second must not end the pool under the first's calls.
  const close = () =>
    (closing ??= (async () => {
      await Promise.all([http1 ? closeHttp1(http1, prepared.requestTimeout) : undefined, http2Listener?.close()]);
      await prepared.sql.end({ timeout: 5 });
    })());
  try {
    if (http1) await listen(http1, settings.http1Port!, settings.listenHost);
    if (http2Listener) await listen(http2Listener.server, settings.http2Port!, settings.listenHost);
  } catch (error) {
    await close();
    throw error;
  }
  return { http1, http2: http2Listener?.server ?? null, close };
}
