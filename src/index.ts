export { createService, startService, ServiceSettingsError, type RunningService } from './create-service.ts';
export {
  SURFACE_NAMES,
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  type SurfaceName,
  type ServiceSettings,
  type ServiceTokenCheckSettings,
  type GraphqlSettings,
  type ConnectSettings,
  type DatabaseSettings,
} from './settings.ts';
export { MCP_PATH } from './login-discovery.ts';
export { requestPath, DEFAULT_MAX_REQUEST_BODY_SIZE } from 'node-http-refusal';
export { GRAPHQL_PATH } from 'graphql-surface';
export { PATH_PREFIX as REST_PATH_PREFIX, OPENAPI_PATH } from 'rest-surface';
export { JSON_RPC_PATH } from 'jsonrpc-surface';
export { TENANT_HEADER, runModeOf } from 'jwt-tenant-auth';
export type { RunMode, TrustedIssuer, ClaimsMapper, ClaimsMapping } from 'jwt-tenant-auth';
// What a service author needs to write handlers, so a service depends on this package alone.
export {
  declaredError,
  badInput,
  newId,
  newWireId,
  encodeId,
  decodeId,
  MASKED_MESSAGE,
  ServiceDefinitionError,
  TenantWallError,
  IDEMPOTENCY_KEY_TABLE_SQL,
  type Caller,
  type Handler,
  type HandlerContext,
  type Logger,
  type WallGap,
} from 'graphql-command-runner';
