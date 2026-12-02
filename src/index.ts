export { createService, ServiceSettingsError, REQUEST_TIMEOUT_MS } from './create-service.ts';
export {
  SURFACE_NAMES,
  BUILT_SURFACES,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  type SurfaceName,
  type ServiceSettings,
  type ServiceTokenCheckSettings,
  type GraphqlSettings,
  type DatabaseSettings,
} from './settings.ts';
export { MCP_PATH } from './login-discovery.ts';
export { requestPath } from './router.ts';
export { GRAPHQL_PATH, DISCARD_MAX_BYTES, DISCARD_MAX_MS } from 'graphql-surface';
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
  type Caller,
  type Handler,
  type HandlerContext,
  type Logger,
  type WallGap,
} from 'graphql-command-runner';
