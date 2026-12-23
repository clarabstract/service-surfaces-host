import type { Logger } from 'graphql-command-runner';
/** The least time between two log lines about issuer keys that can't be fetched. */
export declare const ISSUER_KEYS_LOG_INTERVAL_MS = 30000;
/**
 * Logs a token check that threw: at error with the cause, except for
 * jwt-tenant-auth's IssuerKeysUnavailableError (told by its name), which
 * anyone can cause with a forged token naming a trusted issuer. That one is
 * logged at warn, with its message and no stack, at most once every
 * `ISSUER_KEYS_LOG_INTERVAL_MS`; the next line counts the ones left out.
 */
export declare function logAuthenticateFailure(logger: Logger, error: unknown, context?: Record<string, unknown>): void;
