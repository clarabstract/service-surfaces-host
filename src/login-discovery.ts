// OAuth 2.0 Protected Resource Metadata (RFC 9728) for the MCP endpoint, so
// an MCP client can find out where to log in. It is the one thing the
// service serves without a token.
import { MCP_PATH } from 'mcp-tools-surface';

export { MCP_PATH };
const WELL_KNOWN = '/.well-known/oauth-protected-resource';

export interface LoginDiscovery {
  /** The request path the document is served at. */
  readonly path: string;
  /** The document's absolute address, at the public origin: what the MCP surface's challenges point at. */
  readonly url: string;
  /** The document's JSON text. */
  readonly body: string;
}

/**
 * The metadata for the resource `<origin>/mcp`. RFC 9728 section 3.1 puts the
 * well-known segment between the host and the resource's path, so it is
 * served at `/.well-known/oauth-protected-resource/mcp`.
 */
export function loginDiscovery(options: { publicOrigin: string; trustedIssuers: readonly string[]; serviceName: string }): LoginDiscovery {
  const resource = `${options.publicOrigin}${MCP_PATH}`;
  const document = {
    resource,
    authorization_servers: [...options.trustedIssuers],
    scopes_supported: [`${options.serviceName}:read`, `${options.serviceName}:write`],
    bearer_methods_supported: ['header'],
  };
  const path = `${WELL_KNOWN}${MCP_PATH}`;
  return { path, url: `${options.publicOrigin}${path}`, body: JSON.stringify(document) };
}
