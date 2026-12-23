import type { Plugin } from 'graphql-yoga';
import { type Logger } from 'graphql-command-runner';
/** Records that this request's document went to `execute`, so its errors are judged as the runner's. */
export declare function markExecuted(request: unknown): void;
/**
 * Rewrites every answer Yoga is about to send so each error carries one of
 * the table's GraphQL codes and nothing else: Yoga's own codes become
 * `BAD_USER_INPUT`, anything unrecognised is masked and logged, and every
 * other extension, every `http` status or header not set by this surface,
 * and the result's top-level `extensions` are dropped. A request that never
 * ran gets its outcome's HTTP status; one that ran answers 200.
 */
export declare function useTableErrorCodes(logger: Logger): Plugin;
