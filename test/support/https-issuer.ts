// In production the token check takes only https issuers, so the local
// issuer (plain http on loopback) can't be listed. These give a local issuer
// an https name: its tokens carry that name as `iss`, and a stand-in `fetch`
// for the token check answers the https key URL from the local issuer. Only
// the transport is faked; the keys, signatures and fetch timing are real.
import type { LocalIssuer, LocalTokenRequest } from 'jwt-tenant-auth/local-issuer';
import type { TrustedIssuer } from 'jwt-tenant-auth';

export interface HttpsIssuer {
  readonly issuer: string;
  readonly keysUrl: string;
  readonly trustedIssuer: TrustedIssuer;
  readonly local: LocalIssuer;
  /** How many times its keys were asked for. */
  keyFetches: number;
  issueToken(request: LocalTokenRequest): Promise<string>;
}

export function httpsIssuer(local: LocalIssuer, host: string): HttpsIssuer {
  const issuer = `https://${host}/`;
  const keysUrl = `https://${host}/.well-known/jwks.json`;
  return {
    issuer,
    keysUrl,
    local,
    keyFetches: 0,
    trustedIssuer: { issuer, keysUrl, claims: local.trustedIssuer.claims },
    issueToken: (request) => local.issueToken({ ...request, claims: { ...request.claims, iss: issuer } }),
  };
}

/**
 * Has the process's `fetch` serve each https issuer's key URL from its local
 * issuer, and gives what puts the real one back. The token check takes
 * `fetch` when it is set up.
 */
export function standInKeysFetch(issuers: readonly HttpsIssuer[]): () => void {
  const real = globalThis.fetch;
  const keys = keysFetch(issuers, real);
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith('https:') ? keys(input, init) : real(input, init);
  };
  return () => {
    globalThis.fetch = real;
  };
}

/** A `fetch` that serves each https issuer's key URL from its local issuer, and fails for anything else. */
function keysFetch(issuers: readonly HttpsIssuer[], fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const found = issuers.find((i) => i.keysUrl === url);
    if (!found) throw new TypeError(`fetch failed: no stand-in for ${url}`);
    found.keyFetches++;
    return fetch(found.local.trustedIssuer.keysUrl, init);
  };
}
