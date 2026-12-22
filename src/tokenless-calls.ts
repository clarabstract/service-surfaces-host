import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenCheck } from 'jwt-tenant-auth';

// A surface refuses a call in its own form (gRPC with a 200), so an answer
// alone doesn't show that its caller has no token. The token check does know,
// but not which call it is asked about. This joins the two.

const currentCall = new AsyncLocalStorage<() => void>();

/** Handles one call. `onTokenless` runs if it turns out to be answered without a valid token. */
export function handleCall(onTokenless: () => void, handle: () => void): void {
  currentCall.run(onTokenless, handle);
}

/** Says that the call now being handled is answered without a valid token. */
export function answeredWithoutToken(): void {
  currentCall.getStore()?.();
}

/** The same token check, which also says so when it finds no valid token, or can't tell. */
export function noticingTokenless(tokenCheck: TokenCheck): TokenCheck {
  return {
    trustedIssuers: tokenCheck.trustedIssuers,
    // Only asked about a token already found valid.
    authenticateInTenant: (headers, tenantId) => tokenCheck.authenticateInTenant(headers, tenantId),
    async authenticate(headers) {
      try {
        const result = await tokenCheck.authenticate(headers);
        if (!result.ok && result.outcome === 'unauthenticated') answeredWithoutToken();
        return result;
      } catch (error) {
        answeredWithoutToken();
        throw error;
      }
    },
  };
}
