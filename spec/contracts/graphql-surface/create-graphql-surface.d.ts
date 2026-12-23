import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Logger } from 'graphql-command-runner';
import type { Authenticate } from 'jwt-tenant-auth';
import { type Runner } from './run-with-runner-plugin.ts';
export declare const GRAPHQL_PATH = "/graphql";
export interface GraphqlSurfaceOptions {
    /** The command runner: its schema, and its `execute`, which runs every document. */
    runner: Runner;
    /** The one token check. The surface verifies no tokens itself. */
    authenticate: Authenticate;
    /**
     * The service's mode. Exactly `'development'` runs any document; anything
     * else (`'test'`, `'production'`, another string, or nothing) runs only
     * registered documents and refuses introspection.
     */
    mode?: string;
    /** Registered documents, by ID. */
    registeredDocuments?: Readonly<Record<string, string>>;
    /** The largest request body accepted, in bytes. 1 MiB by default. */
    maxRequestBodySize?: number;
    logger?: Logger;
}
export interface GraphqlSurface {
    readonly path: '/graphql';
    /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
    handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
/**
 * The GraphQL endpoint, for the host's router to send `/graphql` to. Throws a
 * TypeError naming every problem with the options, including any registered
 * document that doesn't parse, isn't valid against the schema or uses
 * introspection.
 */
export declare function createGraphqlSurface(options: GraphqlSurfaceOptions): GraphqlSurface;
