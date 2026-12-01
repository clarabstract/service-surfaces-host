import http from 'node:http';
import postgres from 'postgres';
import { createYoga } from 'graphql-yoga';
import { createCommandRunner, loadTypeDefs, type Handler, type Logger } from 'graphql-command-runner';
import { useAuthenticateBeforeBody, type Authenticate } from './authenticate-plugin.ts';
import { useRequestBodyLimit } from './body-limit-plugin.ts';
import { yogaLogger } from './yoga-logger.ts';

export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 30_000;
export const GRAPHQL_PATH = '/graphql';

/** Settings for the service's Postgres pool: a connection URL, or postgres.js options with an optional `url`. */
export type DatabaseSettings = string | (postgres.Options<Record<string, postgres.PostgresType>> & { url?: string });

export interface ServiceOptions {
  /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. */
  serviceName: string;
  /** The service's `schema.graphql` and the framework's `framework.graphql`. */
  schemaFiles: readonly string[];
  /** One handler per query and mutation in the schema, keyed by operation name. */
  handlers: Readonly<Record<string, Handler>>;
  /** How to reach Postgres, as the service's own login: one that owns no tables. */
  database: DatabaseSettings;
  /** Turns a request's headers into its caller, or nothing when there's no valid token. */
  authenticate: Authenticate;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
  /** Which database schemas the startup wall check covers. Every non-system schema by default. */
  databaseSchemas?: readonly string[];
}

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

function connect(database: DatabaseSettings): postgres.Sql {
  const quiet = { onnotice: () => {} };
  if (typeof database === 'string') return postgres(database, quiet);
  const { url, ...options } = database;
  return url ? postgres(url, { ...quiet, ...options }) : postgres({ ...quiet, ...options });
}

/**
 * Prepares a service and returns its HTTP server, not yet listening. It
 * refuses (rejects) if the handlers and operations don't match one to one, if
 * an operation allows no roles, or if the database login could see past the
 * tenant wall. Closing the server ends the database pool.
 */
export async function createService(options: ServiceOptions): Promise<http.Server> {
  const logger = options.logger ?? consoleLogger;
  const maxRequestBodySize = options.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 0) {
    throw new TypeError('maxRequestBodySize must be a whole number of bytes');
  }
  if (typeof options.authenticate !== 'function') throw new TypeError('authenticate must be a function');

  const typeDefs = await loadTypeDefs(options.schemaFiles);
  const sql = connect(options.database);
  let runner;
  try {
    runner = await createCommandRunner({
      typeDefs,
      handlers: options.handlers,
      sql,
      serviceName: options.serviceName,
      logger,
      ...(options.databaseSchemas ? { wallCheck: { schemas: options.databaseSchemas } } : {}),
    });
  } catch (error) {
    await sql.end({ timeout: 5 });
    throw error;
  }

  const yoga = createYoga({
    schema: runner.schema,
    graphqlEndpoint: GRAPHQL_PATH,
    multipart: false,
    // Replaced by useRequestBodyLimit, which answers 413 for a chunked body too.
    maxRequestBodySize: false,
    graphiql: false,
    landingPage: false,
    cors: false,
    batching: false,
    maskedErrors: { isDev: false },
    logging: yogaLogger(logger),
    plugins: [useAuthenticateBeforeBody(options.authenticate, logger), useRequestBodyLimit(maxRequestBodySize)],
  });

  // The dispatch only routes. Each surface checks the token in its own
  // library's hook; nothing is passed along with the request.
  const server = http.createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => {
    const url = req.url ?? '/';
    const query = url.indexOf('?');
    const path = query === -1 ? url : url.slice(0, query);
    if (path === GRAPHQL_PATH) {
      void yoga(req, res);
      return;
    }
    res.writeHead(404, { 'content-length': '0', connection: 'close' }).end();
  });
  server.once('close', () => {
    void sql.end({ timeout: 5 });
  });
  return server;
}
