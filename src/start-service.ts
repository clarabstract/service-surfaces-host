import postgres from 'postgres';
import { adminDocuments } from 'admin-ui-surface';
import { readPageFiles } from 'graphql-admin-ui';
import { createCommandRunner } from 'graphql-command-runner';
import { createConnectSurface } from 'connect-surface';
import { createGraphqlSurface } from 'graphql-surface';
import { createJsonRpcSurface } from 'jsonrpc-surface';
import { createMcpSurface } from 'mcp-tools-surface';
import { createRestSurface } from 'rest-surface';
import { adminUiMounts } from './admin-ui.ts';
import { cleanLogger } from './clean-logger.ts';
import { poolOptions, urlOf } from './database-url.ts';
import { readHostPart, runnerDefinition } from './definition.ts';
import { Problems } from './errors.ts';
import { createHttp1Listener } from './http1-listener.ts';
import { createHttp2Listener } from './http2-listener.ts';
import { listen, type Listener } from './listener.ts';
import { AUDIENCE_PATH, loginDiscovery } from './login-discovery.ts';
import { handleEscapedErrors } from './process-errors.ts';
import { createRouter, type Mount } from './router.ts';
import { readSettings, readSignInApp } from './settings.ts';
import { noticingTokenless } from './tokenless-calls.ts';
import type { HostedService, RunningService, ServiceSettings } from './types.ts';

/** How long calls in flight have to finish once the service is closing. */
const DRAIN_MS = 6_000;
/** How long the pool's connections have, after that, to finish what they are doing. */
const POOL_GRACE_MS = 1_000;
/** The largest message Connect can be told to take: gRPC gives a length 32 bits. */
const CONNECT_MAX_BYTES = 0xffffffff;

const after = (ms: number): { readonly passed: Promise<void>; cancel(): void } => {
  let timer: NodeJS.Timeout;
  const passed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { passed, cancel: () => clearTimeout(timer) };
};

/** Ends the pool: what still runs on it after `graceMs` is cut off. Never rejects, and never takes much longer. */
async function endPool(sql: postgres.Sql, graceMs: number): Promise<void> {
  const limit = after(graceMs + 250);
  await Promise.race([sql.end({ timeout: graceMs / 1000 }).catch(() => {}), limit.passed]);
  limit.cancel();
}

/**
 * Starts a service: checks everything, then listens. It does these in
 * order, and the first that fails rejects:
 *
 * 1. The settings and the host's part of the definition are checked,
 *    types included, because they may come from JSON.
 * 2. The runner checks the definition and the handlers, and then the
 *    database, on one connection to `directDatabaseUrl`. This happens
 *    whichever surfaces are off.
 * 3. Each surface that is on is set up, and then the admin UI if it
 *    is on.
 * 4. The ports are opened. When this resolves, the service answers on
 *    every port it was given.
 *
 * No port opens before steps 1 to 3 have passed. When it rejects,
 * nothing is left listening and no database connection is left open.
 * No error it rejects with holds a database URL or a password.
 *
 * From then until it is closed, the process getting `SIGTERM`, as a
 * host such as Cloud Run sends before it stops a container, calls
 * `close`. No other signal is handled.
 *
 * From when the ports open until `close` resolves, the host handles
 * `uncaughtException` and `unhandledRejection`. Each such error is
 * logged as a `RequestFailureRecord` with `surface: null` and
 * `processError: true`. The first one starts `close`, and the
 * process ends with exit code 1 when `close` resolves. Later ones
 * during that close are logged and change nothing else. Before the
 * ports open and after `close` resolves, the host installs no such
 * handler; an error that escapes before the ports open rejects
 * `startService`.
 *
 * Apart from that one case the host never exits the process: it
 * ends by itself once `close` is done, unless the service's own code
 * keeps it running.
 *
 * @throws {ServiceConfigurationError} (by rejecting) A setting breaks
 *   a rule that `ServiceSettings` gives, such as no
 *   `directDatabaseUrl` or no port, an issuer breaks a rule of the
 *   token check's, or `surfaces`, `adminUi` or `connectService`
 *   breaks a rule that `HostedServiceDefinition` gives. So does a
 *   production service whose admin UI is on and that has no
 *   `signInApp`. That problem's `name` is `signInApp`, and so it is
 *   in every mode for one that isn't an object. For one that breaks a
 *   rule it is `signInApp.issuer` or `signInApp.clientId`.
 * @throws {ServiceDefinitionError} (by rejecting) The runner's own
 *   error, unchanged: such as operations and handlers that don't
 *   match one to one, with every mismatch named, or `schemas` it
 *   can't use.
 * @throws {StartupCheckError} (by rejecting) The runner's own error,
 *   unchanged: it couldn't vouch for the database, such as when
 *   `directDatabaseUrl` can't be reached, or leads to another
 *   database than `databaseUrl`.
 * @throws {TenantWallError} (by rejecting) pg-tenant-guard's own
 *   error, unchanged: a table the wall isn't really on, or a login
 *   that it doesn't hold, named with the reason. This package doesn't
 *   export the class, so tell it by its `name`, `TenantWallError`.
 * @throws {AdminUiSetupError} (by rejecting) admin-ui-surface's own
 *   error, unchanged, when the admin UI is on and can't be set up for
 *   this service, such as when the ID of one of its `documents`
 *   starts with `admin-ui:`. It comes from step 3, so never before
 *   the database has passed, and is never about `signInApp`. This
 *   package doesn't export the class, so tell it by its `name`,
 *   `AdminUiSetupError`.
 * @throws {Error} (by rejecting) A surface's own error, unchanged,
 *   when that surface can't serve this service, such as when
 *   `connectService` no longer matches the schema.
 * @throws {Error} (by rejecting) Node's own error when a port can't
 *   be opened, with its `code`, such as `EADDRINUSE`.
 *
 * Leaves to the runner and pg-tenant-guard finding what is wrong with
 * a service, its tables and its login. `RunningService` says what is
 * served, and what is left to the surfaces.
 */
export async function startService(service: HostedService, settings: ServiceSettings): Promise<RunningService> {
  const problems = new Problems();
  const read = readSettings(settings, problems);
  const { surfaces, connectService, adminUi } = readHostPart(service, problems);
  const signInApp = adminUi ? readSignInApp(settings, problems) : undefined;
  problems.check();

  const logger = cleanLogger(read.logger);
  const tokenCheck = noticingTokenless(read.tokenCheck);
  const { mode, requestTimeoutMs, maxRequestBodyBytes: maxRequestBodySize } = read;
  const definition = runnerDefinition(service);
  const sql = postgres(poolOptions(read.database, String(definition.name)));
  let closing: Promise<void> | undefined;
  const listeners: Listener[] = [];

  try {
    const runner = await createCommandRunner({
      ...definition,
      handlers: service.handlers,
      sql,
      ...(service.schemas !== undefined ? { schemas: service.schemas } : {}),
      wallCheck: { connectionUrl: urlOf(read.directDatabase, String(definition.name)) },
      logFailure: (failure) => logger.error('an operation failed', { ...failure }),
    });

    // Served, and pointed at by the MCP surface's challenges, only while MCP is on.
    const discovery = surfaces.includes('mcp')
      ? loginDiscovery({ publicOrigin: read.publicOrigin, trustedIssuers: tokenCheck.trustedIssuers, scopes: runner.service.scopes })
      : null;
    const { authenticate } = tokenCheck;
    const shared = { runner, maxRequestBodySize, logger };
    const own = definition.documents;
    const registeredDocuments = adminUi ? { ...own, ...adminDocuments(runner.service, own ?? {}) } : own;
    const mounts = surfaces.map((surface): Mount => {
      switch (surface) {
        case 'graphql': {
          const { path, handle } = createGraphqlSurface({
            ...shared,
            tokenCheck,
            mode,
            ...(registeredDocuments !== undefined ? { registeredDocuments } : {}),
          });
          return { surface, path, handle };
        }
        case 'rest': {
          const { pathPrefix, handle } = createRestSurface({ ...shared, authenticate });
          return { surface, pathPrefix, handle };
        }
        case 'jsonrpc': {
          const { path, handle } = createJsonRpcSurface({ ...shared, authenticate });
          return { surface, path, handle };
        }
        case 'connect': {
          const { pathPrefix, handle } = createConnectSurface({
            ...shared,
            authenticate,
            service: connectService!,
            maxRequestBodySize: Math.min(maxRequestBodySize, CONNECT_MAX_BYTES),
          });
          return { surface, pathPrefix, handle };
        }
        case 'mcp': {
          const { path, handle } = createMcpSurface({ ...shared, tokenCheck, resourceMetadataUrl: discovery!.url });
          return { surface, path, handle };
        }
      }
    });

    if (adminUi) {
      const audience = read.publicOrigin + AUDIENCE_PATH;
      mounts.push(...adminUiMounts({ service: runner.service, tokenCheck, audience, files: readPageFiles(), mode, logger, ...(signInApp ? { signInApp } : {}) }));
    }

    let isClosing = false;
    const route = createRouter({ mounts, discovery, tokenCheck, logger, closing: () => isClosing });
    const http1 = read.http1Port === undefined ? null : createHttp1Listener(route, { requestTimeoutMs, logger });
    const http2 = read.http2Port === undefined ? null : createHttp2Listener(route, { requestTimeoutMs, logger });

    let stopHandlingErrors: (() => void) | undefined;
    const onSigterm = () => void close();
    const closeAll = async () => {
      const began = performance.now();
      const cutOff = after(DRAIN_MS);
      void cutOff.passed.then(() => listeners.forEach((listener) => listener.cut()));
      const limit = after(DRAIN_MS + 250);
      await Promise.race([Promise.all(listeners.map((listener) => listener.stop())), limit.passed]);
      cutOff.cancel();
      limit.cancel();
      // An operation outlives a caller that went away, and has as long as any other to finish.
      await endPool(sql, Math.max(0, DRAIN_MS - (performance.now() - began)) + POOL_GRACE_MS);
      process.off('SIGTERM', onSigterm);
      stopHandlingErrors?.();
    };
    const close = (): Promise<void> => {
      isClosing = true;
      return (closing ??= closeAll());
    };

    // Production serves every address. Anything else is for this machine alone.
    const host = mode === 'production' ? undefined : '127.0.0.1';
    const open = async (listener: Listener | null, port: number | undefined): Promise<number | null> => {
      if (!listener) return null;
      // Closed while it was starting, by an error that escaped once the first port was open.
      if (closing) throw new Error('The service closed before it had started.');
      listeners.push(listener);
      return listen(listener.server, port!, host, logger, () => {
        stopHandlingErrors ??= handleEscapedErrors(logger, close);
      });
    };
    try {
      const http1Port = await open(http1, read.http1Port);
      const http2Port = await open(http2, read.http2Port);
      process.on('SIGTERM', onSigterm);
      return { http1Port, http2Port, close };
    } catch (error) {
      await close();
      throw error;
    }
  } catch (error) {
    if (!closing) await endPool(sql, POOL_GRACE_MS);
    throw error;
  }
}
