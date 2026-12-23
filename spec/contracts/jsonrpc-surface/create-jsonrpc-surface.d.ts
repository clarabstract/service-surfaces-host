import type { IncomingMessage, ServerResponse } from 'node:http';
import { type CommandRunner, type Logger } from 'graphql-command-runner';
import { type Authenticate } from 'jwt-tenant-auth';
/** The one path the surface answers. */
export declare const JSON_RPC_PATH = "/jsonrpc";
export declare const DEFAULT_MAX_BATCH_SIZE = 20;
/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type { Authenticate };
/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;
export interface JsonRpcSurfaceOptions {
    runner: Runner;
    authenticate: Authenticate;
    /** The largest request body accepted, in bytes. 1 MiB by default. */
    maxRequestBodySize?: number;
    /** The most calls a batch may hold. 20 by default. */
    maxBatchSize?: number;
    logger?: Logger;
}
export interface JsonRpcSurface {
    /** The one path the surface answers: `/jsonrpc`. */
    readonly path: string;
    /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
    handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
/**
 * The JSON-RPC 2.0 surface: one method per operation. Throws a TypeError
 * naming every problem with the options.
 */
export declare function createJsonRpcSurface(options: JsonRpcSurfaceOptions): JsonRpcSurface;
