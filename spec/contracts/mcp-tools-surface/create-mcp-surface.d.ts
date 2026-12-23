import type { IncomingMessage, ServerResponse } from 'node:http';
import { type CommandRunner, type Logger } from 'graphql-command-runner';
import { type TokenCheck } from 'jwt-tenant-auth';
export declare const MCP_PATH = "/mcp";
/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;
export interface McpSurfaceOptions {
    /** The command runner: its schema and operations become the tools, and its `execute` runs every call. */
    runner: Runner;
    /** The one token check. The surface verifies no tokens itself. */
    tokenCheck: Pick<TokenCheck, 'authenticate' | 'authenticateInTenant'>;
    /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. Also the server's name. */
    serviceName: string;
    /** The absolute URL of the login discovery document (the protected-resource metadata), which every challenge points at. */
    resourceMetadataUrl: string;
    /** The largest request body accepted, in bytes. 1 MiB by default. */
    maxRequestBodySize?: number;
    logger?: Logger;
}
export interface McpSurface {
    readonly path: '/mcp';
    /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
    handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
/**
 * The MCP endpoint, for the host's router to send `/mcp` to. Each operation
 * of the runner's schema is one tool. Throws a TypeError naming every problem
 * with the options, including an operation whose arguments can't be described.
 */
export declare function createMcpSurface(options: McpSurfaceOptions): McpSurface;
