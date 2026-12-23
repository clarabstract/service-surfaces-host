import type { Plugin } from 'graphql-yoga';
import { type Caller, type Logger } from 'graphql-command-runner';
import { type Authenticate } from 'jwt-tenant-auth';
/** The caller the token check put on this request's server context, if any. */
export declare function callerOf(context: unknown): Caller | undefined;
/**
 * The token check, in Yoga's `onRequest`, which runs before anything reads
 * the body. It puts itself first among every plugin's `onRequest` hooks (as
 * Yoga's own config plugin does), so none of Yoga's built-in request hooks,
 * such as the health check, answers a request before the token is checked.
 *
 * A refusal answers at once with `Connection: close` (the surface then
 * destroys the connection once the answer is written); a caller goes on the
 * request's own server context, which Yoga uses as the GraphQL context.
 */
export declare function useAuthenticateFirst(authenticate: Authenticate, logger: Logger): Plugin;
