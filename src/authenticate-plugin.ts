import type { Plugin } from 'graphql-yoga';
import { CALLER_KEY, MASKED_MESSAGE, type Caller, type Logger } from 'graphql-command-runner';

/**
 * The one token check, given a request's headers. It returns the caller, or
 * nothing when there's no valid token. It's injected, so the host verifies
 * no tokens itself.
 */
export type Authenticate = (headers: Headers) => Caller | null | undefined | Promise<Caller | null | undefined>;

function refusal(fetchAPI: { Response: typeof Response }, status: number, body: unknown, headers: Record<string, string> = {}): Response {
  // `Connection: close` makes Node close the socket after the answer instead
  // of reading the rest of the body to reuse the connection.
  return new fetchAPI.Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', connection: 'close', ...headers },
  });
}

/**
 * A Yoga plugin that calls `authenticate` in `onRequest`, which runs before
 * Yoga reads any of the body. Without a caller it answers 401 with
 * `WWW-Authenticate: Bearer` and `Connection: close`. With one, it puts the
 * caller on Yoga's per-request server context, which Yoga merges into the
 * GraphQL context the runner's resolvers read.
 */
export function useAuthenticateBeforeBody(authenticate: Authenticate, logger: Logger): Plugin {
  return {
    async onRequest({ request, serverContext, endResponse, fetchAPI }) {
      let caller: Caller | null | undefined;
      try {
        caller = await authenticate(request.headers);
      } catch (error) {
        logger.error('authenticate failed', { error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : error });
        endResponse(refusal(fetchAPI, 500, { errors: [{ message: MASKED_MESSAGE, extensions: { code: 'INTERNAL_SERVER_ERROR' } }] }));
        return;
      }
      if (!caller) {
        endResponse(
          refusal(fetchAPI, 401, { errors: [{ message: 'A valid bearer token is required.', extensions: { code: 'UNAUTHENTICATED' } }] }, {
            'www-authenticate': 'Bearer',
          }),
        );
        return;
      }
      (serverContext as Record<string, unknown>)[CALLER_KEY] = caller;
    },
  };
}
