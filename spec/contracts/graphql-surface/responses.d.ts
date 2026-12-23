import { GraphQLError } from 'graphql';
import { type Outcome } from 'graphql-command-runner';
/** The parts of Yoga's Fetch API a refusal needs. */
export interface ResponseFetchAPI {
    Response: typeof Response;
}
/** The HTTP status a request-level error of each outcome is answered with. */
export declare const STATUS_BY_OUTCOME: Readonly<Record<Outcome, number>>;
/**
 * A GraphQL error body answered before Yoga reads the request: one error with
 * the outcome's GraphQL code. Every one carries `Connection: close`, so Node
 * closes the socket instead of reading the rest of the body to reuse it.
 */
export declare function refusal(fetchAPI: ResponseFetchAPI, outcome: Outcome, message: string, options?: {
    status?: number;
    headers?: Record<string, string>;
}): Response;
/** The masked answer to a fault of the service's own. */
export declare function internalRefusal(fetchAPI: ResponseFetchAPI): Response;
interface SurfaceHttp {
    status: number;
    headers?: Record<string, string>;
}
/**
 * A GraphQL error raised by this surface itself, whose HTTP status and
 * headers are kept when it is answered. Status and headers on any other error
 * are dropped.
 */
export declare function surfaceError(outcome: Outcome, message: string, http: SurfaceHttp): GraphQLError;
/** The status and headers this surface gave an error it raised, if it raised it. */
export declare function httpOfSurfaceError(error: unknown): SurfaceHttp | undefined;
export {};
