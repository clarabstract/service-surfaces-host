import type { IncomingMessage, ServerResponse } from 'node:http';
import { type CommandRunner, type Logger } from 'graphql-command-runner';
import { type Authenticate } from 'jwt-tenant-auth';
/** Every route starts with this: `/api/<operation>`. */
export declare const PATH_PREFIX = "/api/";
/** Where the OpenAPI document is served (GET, with a token like any route). */
export declare const OPENAPI_PATH = "/api/openapi.json";
/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type { Authenticate };
/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;
export interface RestSurfaceOptions {
    runner: Runner;
    authenticate: Authenticate;
    /** The OpenAPI document's title. */
    serviceName: string;
    /** The largest request body accepted, in bytes. 1 MiB by default. */
    maxRequestBodySize?: number;
    logger?: Logger;
}
export interface RestSurface {
    /** Every path the surface answers starts with this: `/api/`. */
    readonly pathPrefix: string;
    /** The request listener for every path under `pathPrefix`, for both `request` and `checkContinue`. */
    handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
    /** The OpenAPI 3.1 document, as plain data. */
    readonly openApi: Readonly<Record<string, unknown>>;
}
/**
 * The REST surface: one route per operation. Throws a TypeError naming every
 * problem with the options, and graphql-input-json-schema's errors for an
 * argument it can't describe (a custom scalar other than the framework's, a
 * recursive input type).
 */
export declare function createRestSurface(options: RestSurfaceOptions): RestSurface;
