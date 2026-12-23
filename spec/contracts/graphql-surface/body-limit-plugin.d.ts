import type { Plugin } from 'graphql-yoga';
import { type Logger } from 'graphql-command-runner';
export declare const TOO_LARGE_MESSAGE = "The request body is too large.";
/**
 * Refuses a request body over `limit` bytes: up front from `Content-Length`,
 * and while streaming whether or not a length was stated. Runs after the
 * token check, so a caller without a token gets 401 whatever it sends.
 * Node's HTTP parser already refuses a Content-Length that isn't digits; if
 * one ever got here, `Number` gives NaN, which isn't over the limit, and the
 * streamed count below still holds.
 */
export declare function useRequestBodyLimit(limit: number, logger: Logger): Plugin;
