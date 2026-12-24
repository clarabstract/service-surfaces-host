// The public types, with what each promises.
import type { DescService } from '@bufbuild/protobuf';
import type { SignInApp } from 'admin-ui-surface';
import type { FailureRecord, Handler, ServiceDefinition, Surface } from 'graphql-command-runner';
import type { FailureLogger, TrustedIssuer } from 'jwt-tenant-auth';

/**
 * A service as its author writes it, without its handlers: the
 * runner's `ServiceDefinition`, and what only the host needs. Nothing
 * in it depends on where the service runs.
 *
 * Running and refusing documents is graphql-surface's. What the
 * admin UI serves is admin-ui-surface's, and the page is
 * graphql-admin-ui's.
 */
export interface HostedServiceDefinition extends ServiceDefinition {
  /**
   * The documents the GraphQL surface runs, by the ID a request gives
   * to name one. The same documents go to the runner's `documents`,
   * so `startService` checks each one as `execute` would before any
   * port opens, whether or not GraphQL is on. One the runner would
   * refuse stops it with a `ServiceDefinitionError` that lists
   * `document_refused`, naming the document, rather than failing on
   * every call.
   *
   * While the admin UI is on, GraphQL has one more document for each
   * operation: exactly what admin-ui-surface's `adminDocuments`
   * gives. Their IDs start with `admin-ui:`, and a document here
   * whose ID does too stops `startService` with an
   * `AdminUiSetupError`. While it is off, none of them is there and
   * no ID is kept.
   *
   * Outside development mode these are the only ones it runs: a
   * request that sends a document's text instead, introspection
   * included, is refused as bad input. So in production, with no
   * `documents` and the admin UI off, a service answers no operation
   * over GraphQL, though it starts, and its other surfaces serve
   * every operation all the same. In development mode a request may
   * also send any text.
   *
   * How a request names a document is the GraphQL surface's.
   * Default: none.
   */
  readonly documents?: { readonly [id: string]: string };
  /**
   * `false` switches a surface off for this service. Default: every
   * surface is on. At least one has to stay on.
   *
   * The addresses of a surface that is off are answered like any
   * other path nothing serves. With `mcp` off the login discovery
   * document isn't served either. The audience stays the same, so
   * that tokens issued before the switch still work.
   */
  readonly surfaces?: { readonly [S in Surface]?: boolean };
  /**
   * `false` switches the admin UI off for this service. Default: it
   * is on. It is always off while `graphql` is off, whatever this
   * says, and `true` is then no mistake.
   *
   * It isn't one of the `surfaces`, so it doesn't count as the one
   * that has to stay on. Its page comes with this package, and there
   * is nothing else to give for it here. In production it needs
   * `ServiceSettings.signInApp`. While it is off, its addresses are
   * answered like any other path nothing serves.
   */
  readonly adminUi?: boolean;
  /**
   * The names of the schemas that handlers' unqualified names resolve
   * in, handed to the runner as given. Only the runner checks them,
   * so a list it can't use stops `startService` with a
   * `ServiceDefinitionError` that lists `schemas_invalid`, and
   * `describeDeployment` gives it back unchecked. Default:
   * `['public']`.
   */
  readonly schemas?: readonly string[];
  /**
   * The service descriptor that `buf generate` wrote from the
   * protobuf contract generated from this schema. Needed while the
   * Connect surface is on, and ignored while it is off. Its type name
   * can't be `api` while REST is on, or `admin` while the admin UI is
   * on, because their paths would be the same.
   */
  readonly connectService?: DescService;
}

/**
 * A whole service, ready to start.
 *
 * A service's package exports it as `service` from its main entry
 * (`"."` in the package's `exports`), and importing that entry starts
 * nothing and reads no settings. The start file is another file,
 * which imports `service` from there. So a setup finds any service
 * the same way, by importing `service` from the package's main entry,
 * and describes it with `describeDeployment`.
 */
export interface HostedService extends HostedServiceDefinition {
  /** One handler per query and mutation, by the operation's name. */
  readonly handlers: { readonly [operation: string]: Handler };
}

/**
 * Where and how one copy of a service runs. All of it but `logger` is
 * JSON. `settingsFromEnvironment` reads it from the environment;
 * `startService` itself never reads a setting from there.
 */
export interface ServiceSettings {
  /**
   * A `postgres://` or `postgresql://` URL, which mean the same, for
   * the pool that every operation uses, at most 10 connections, with
   * the service's own login: one that owns no tables. It may go
   * through a pooler.
   */
  readonly databaseUrl: string;
  /**
   * A URL in the same form, for the same login and the same database,
   * that goes round any pooler. The startup check runs on one
   * connection to it, which is used for nothing else and is closed
   * before any port opens. Always needed. Where there is no pooler,
   * give the same URL as `databaseUrl`.
   *
   * In production mode, this URL and `databaseUrl` both have to say
   * `sslmode=verify-full`, so that the server's certificate is
   * checked against Node's bundled certificate authorities, unless
   * the host is a loopback IP address. A hosting provider's own URL
   * often says less, such as `sslmode=require`. It is then refused,
   * so a setup has to change that part.
   *
   * In production, the service doesn't start against a remote
   * database if Node trusts any authority beyond its bundled list,
   * however that was added.
   *
   * The host parses each of the two URLs once and gives the driver
   * the parsed settings, never the text. In every mode a URL is
   * refused if `sslmode` appears other than exactly once, if it names
   * more than one host (in the authority or in a `host` or `hostaddr`
   * parameter), or if it has a query parameter other than `sslmode`,
   * `channel_binding` and `application_name`, so `sslrootcert` is
   * refused too. The loopback exception goes by the one host the
   * driver connects to.
   */
  readonly directDatabaseUrl: string;
  /**
   * Where callers reach the service, such as
   * `https://wishlist.example.org`: an https origin, with no path but
   * an optional `/`, and no query, fragment or credentials. In
   * development and test mode it may also be http, on `localhost` or
   * a loopback IP address.
   *
   * The service's one audience is
   * `new URL(publicAddress).origin + '/mcp'`, so every token has to
   * be issued for that address, whichever surface it is used on. That
   * puts the host in lower case and drops a final `/` and a default
   * port: `https://Wishlist.Example.org:443/` gives
   * `https://wishlist.example.org/mcp`. Wherever this contract says
   * the public address, it means that origin.
   *
   * The service takes its own address from here alone, never from a
   * request's `Host` or forwarded headers.
   *
   * Each service has its own origin. Two services must never share
   * one, since they would share an audience and accept each other's
   * tokens.
   */
  readonly publicAddress: string;
  /**
   * The issuers whose tokens are accepted, at least one, under the
   * rules of jwt-tenant-auth's `TokenCheckSettings`.
   */
  readonly trustedIssuers: readonly TrustedIssuer[];
  /**
   * The app at one of the `trustedIssuers` that the admin UI's page
   * signs people in with, under the rules of admin-ui-surface's
   * `SignInApp`. It holds no secret, and anyone can read it from the
   * service.
   *
   * While the admin UI is on, the service doesn't start in production
   * without it, and one that breaks a rule stops it in every mode.
   * Ignored, and not checked, while the admin UI is off.
   */
  readonly signInApp?: SignInApp;
  /**
   * The port to serve HTTP/1.1 on, in plain HTTP without TLS. Left
   * out, HTTP/1.1 isn't served. 0 takes any free port.
   */
  readonly http1Port?: number;
  /**
   * The port to serve HTTP/2 on, in plain HTTP without TLS and
   * without an upgrade
   * from HTTP/1.1: a client has to speak HTTP/2 from the first byte,
   * as native gRPC does. Left out, HTTP/2 isn't served. 0 takes any
   * free port.
   *
   * At least one of the two ports has to be given. Unless both are 0
   * they have to differ.
   */
  readonly http2Port?: number;
  /**
   * The most bytes a surface will take of one request's body, whether
   * or not the request says how long it is. A whole number, at least
   * 1. Default: 1048576 (1 MiB).
   *
   * It holds for the bytes as sent and again for what they
   * decompress to, whatever the encoding, on every surface.
   * Decompression stops as soon as its output passes the limit, and
   * the body is refused; nothing decompresses a whole body before
   * measuring it. A surface that can't stop decompression there
   * refuses compressed bodies, after the token check.
   */
  readonly maxRequestBodyBytes?: number;
  /**
   * How many seconds a request may take to arrive in full, from its
   * first byte to the last of its body. More than 0 and at most 3600.
   * Default: 30.
   */
  readonly requestTimeoutSeconds?: number;
  /**
   * Exactly `development` or `test` names that mode. Anything else,
   * another case or no value included, is production. One mode goes
   * to the token check, to every surface and to the admin UI. Only in
   * development mode does GraphQL run documents other than the ones
   * `HostedServiceDefinition.documents` says it has; test mode is as
   * strict as production there.
   *
   * In development and test mode the service listens on `127.0.0.1`
   * only, and in production mode on every address. Since both ports
   * speak plain HTTP, bearer tokens cross the hop to the service
   * unencrypted: in production it needs a TLS front end, such as
   * Cloud Run's, that is the only way to reach it.
   *
   * In development and test mode nothing on the service's ports
   * issues a token or accepts one from a cookie. jwt-tenant-auth's
   * local issuer publishes only its keys over HTTP.
   */
  readonly mode?: string;
  /**
   * Where the service logs. Default: `console.error` and
   * `console.warn`. A logger that throws changes nothing for a
   * caller.
   */
  readonly logger?: FailureLogger;
}

/**
 * What a deployment setup needs to know of a service. All of it is
 * plain JSON, so it can be printed by one process and read by
 * another. It holds no setting's value.
 */
export interface DeploymentDescription {
  /** The service's `name`, such as `media-wishlist`. */
  readonly name: string;
  /** The service's scopes, as the runner names them. */
  readonly scopes: {
    readonly read: string;
    readonly write: string;
  };
  /** The values of the schema's `Role` enum, in order. */
  readonly roles: readonly {
    readonly name: string;
    readonly description: string | null;
  }[];
  /**
   * What follows the origin of `publicAddress` in the service's one
   * audience, which is what an issuer has to call this service. Build
   * it as `new URL(publicAddress).origin + audiencePath`, because
   * tokens are compared with it exactly as written. For
   * `https://wishlist.example.org/` it is
   * `https://wishlist.example.org/mcp`.
   */
  readonly audiencePath: '/mcp';
  /**
   * The surfaces that are on, always in the order `graphql`, `rest`,
   * `jsonrpc`, `connect`, `mcp`.
   */
  readonly surfaces: readonly Surface[];
  /**
   * `null` when the service's admin UI is off, whether by its own
   * switch or because GraphQL is off. Otherwise the setup makes the
   * sign-in app that the setting `signInApp` names.
   *
   * That app is a public one, with no secret. The setup lets it use
   * the authorization code flow with PKCE and nothing else: no
   * implicit or password grant, and no refresh token.
   * As admin-ui-surface's `SignInDetails` says, the page asks for the
   * service's audience and both of its `scopes`, and signs in only at
   * an issuer whose authorization and token endpoints are on the
   * issuer's own origin.
   *
   * `signInReturnPath` is what follows the origin of `publicAddress`
   * in the one address that app may send a person back to, for
   * signing in and after signing out. Build it as
   * `new URL(publicAddress).origin + signInReturnPath`, and allow no
   * other address and no wildcard. For `https://wishlist.example.org`
   * it is `https://wishlist.example.org/admin/`.
   */
  readonly adminUi: { readonly signInReturnPath: '/admin/' } | null;
  /**
   * The database schemas the service uses, or `['public']`: exactly
   * the list, in the same order, that `startService` hands to the
   * runner. They aren't checked here.
   */
  readonly schemas: readonly string[];
  /**
   * Every setting `settingsFromEnvironment` reads, in the order of
   * its table. `PORT` isn't listed, since the platform sets it and a
   * setup doesn't. On a platform that does, a setup sets neither port
   * for HTTP/1.1, and for HTTP/2 sets `HTTP2_PORT` to the port the
   * platform sends requests to.
   */
  readonly settings: readonly SettingDescription[];
}

/**
 * What the host logs, as the details of one `error` line, about a
 * failure of the service's own outside any operation. It holds
 * nothing from the request and no error's message, because either can
 * hold a token or a stored value.
 *
 * Only the failures the host catches, including an error that
 * escaped everything else (see `startService`): the runner and the
 * surfaces log their own.
 */
export interface RequestFailureRecord {
  /**
   * The surface the request was for, or `null` if for none, the admin
   * UI included.
   */
  readonly surface: Surface | null;
  /** The error and its causes, in the form the runner logs them. */
  readonly errors: FailureRecord['errors'];
  /**
   * True only for an error that escaped everything else, which
   * closes the service, so an operator can tell it from a failed
   * request.
   */
  readonly processError: boolean;
}

/**
 * A service that is listening. Both ports, where there are two, serve
 * the same surfaces with the same token check and the same database
 * pool.
 *
 * **Which surface answers.** A request goes to a surface by its path:
 *
 * | Surface | Path |
 * | --- | --- |
 * | `graphql` | `/graphql` |
 * | `mcp` | `/mcp` |
 * | `jsonrpc` | `/jsonrpc` |
 * | `rest` | every path that starts with `/api/` |
 * | `connect` | every path that starts with `/<type name>/` |
 *
 * The type name is `connectService`'s, such as
 * `/media_wishlist.v1.MediaWishlistService/`. Only the query string
 * is cut off first. A path is otherwise compared as it was sent, case
 * included, and nothing in it is decoded or tidied, so `/graphql/`
 * and `//graphql` are served by nothing. Whatever the method, the
 * surface answers, in its own form.
 *
 * **The admin UI.** While it is on, `/admin` and every path that
 * starts with `/admin/`, compared in the same way, go to
 * admin-ui-surface, whose `AdminUiSurface` says how each is answered.
 * It is given the service's one token check, audience, mode and
 * logger, the settings' `signInApp`, and the page's built files as
 * graphql-admin-ui ships them. What is said below of the surfaces
 * holds for it too.
 *
 * **The login discovery document.** While `mcp` is on, GET and HEAD
 * of `/.well-known/oauth-protected-resource/mcp` are answered 200
 * without a token, as `application/json`. For the public address
 * `https://wishlist.example.org`:
 *
 * ```json
 * {
 *   "resource": "https://wishlist.example.org/mcp",
 *   "authorization_servers": ["https://example.eu.auth0.com/"],
 *   "scopes_supported": [
 *     "media-wishlist:read",
 *     "media-wishlist:write"
 *   ],
 *   "bearer_methods_supported": ["header"]
 * }
 * ```
 *
 * The servers are the trusted issuers, as written and in the
 * settings' order. The MCP surface is given the document's full
 * address, at the public address, for its challenges. Nothing in it
 * ever comes from the request.
 *
 * **Served without a token.** Only that document and, while the admin
 * UI is on, its page's files with where and how to sign in. There is
 * no open health check, and the OpenAPI document and the admin UI's
 * description of the service need a token. The page's files are the
 * one answer without a token that isn't small. The 64 MiB rule below
 * bounds them, not the 1 KiB one.
 *
 * **Everything else.** For any other path, and any other method on
 * the discovery document's, the host checks the token itself:
 *
 * | Token check | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with `WWW-Authenticate: Bearer` |
 * | `notAllowed` | 403 |
 * | `badInput`, `tenantNotNamed` | 400 |
 * | it failed | 500 |
 * | a caller | 404, with no body |
 *
 * The first four have the JSON body `{"message": "..."}`, with the
 * token check's message, or `Unexpected error.` for the 500. None
 * says whether the path exists, and none lists the tenants. The host
 * never picks a tenant for a request, here or for a surface.
 *
 * A refusal of a request without a valid token has a body of at
 * most 1 KiB, on the host's paths and on every surface's. On the
 * host's, a token check message that would make it longer is
 * replaced by `A valid bearer token is required.`
 *
 * **Before the token is checked.** Nothing of a request but its line
 * and headers is parsed or kept, and no `100 Continue` is sent, until
 * a surface has accepted the token. The host itself never reads a
 * body. An answer the host gives to a request that still has a body
 * to send doesn't wait for it: on HTTP/1.1 the connection then closes
 * and anything sent behind the request is never run, and on HTTP/2
 * only that call ends. A client that is still sending may see the
 * connection close before it can read the answer. HTTP/1.1 requests
 * sent on one connection without waiting for answers run one at a
 * time, in order, and a ninth waiting closes the connection.
 *
 * **Limits before a surface sees the request:**
 *
 * - A request's line and headers take at most 16 KiB together. On
 *   HTTP/1.1 they have to arrive within 10 seconds, or
 *   `requestTimeoutSeconds` if that is less.
 * - A request that hasn't arrived in full in `requestTimeoutSeconds`
 *   is ended at most 2 seconds later, whatever surface it is for.
 * - On HTTP/1.1, one over a limit, or not well-formed, is answered
 *   with a bare 408, 431 or 400 when nothing was answered yet, and
 *   the connection closes. One that gives both a `Content-Length` and
 *   a `Transfer-Encoding` isn't well-formed. A kept-open connection
 *   closes after 5 seconds with no request.
 * - On HTTP/2 the 16 KiB counts the decoded header list, not the
 *   compressed bytes. The host checks each call's decoded headers
 *   itself and resets a call over 16 KiB, before any token check,
 *   whether or not the client has acknowledged the server's settings.
 *   Until then Node may hold up to 64 KiB of one header block. A
 *   connection has the same 10 seconds from opening to deliver its
 *   first complete header block, and is closed otherwise. A later
 *   one that starts with no call open has what is left of the 30
 *   seconds below. One that starts while another call on the
 *   connection is open has no deadline of its own, but its size and
 *   the connection's calls and memory are bounded.
 * - On HTTP/2, a call without a valid token ends as soon as its
 *   answer is written, without waiting for the rest of the request.
 *   When the client doesn't take the answer, the call is reset 5
 *   seconds after the token was refused. The login discovery document
 *   is held to the same, and so are the admin UI's sign-in details.
 * - The admin UI's page files have longer, since a slow line may
 *   need it, on both protocols: 60 seconds from when the answer
 *   began. One not fully taken by then is cut off: on HTTP/2 its
 *   call is reset, and on HTTP/1.1 its connection closes.
 * - One process sends at most 64 MiB of page file bodies in any of
 *   the 10-minute spans that follow one another from its start. A
 *   file counts whole when its answer begins. Once a span's 64 MiB
 *   are reached, each further GET of a page file is answered 503,
 *   with no body and `Retry-After: 600`, until the next span, and
 *   the first such refusal in a span is logged at `warn` by a fixed
 *   code. Sign-in details, the description and every surface aren't
 *   counted and go on. So what strangers can make one process send
 *   in page files is bounded whatever the page's size, at about
 *   9 GiB a day, and so is what unread answers hold in memory.
 * - On HTTP/2, one over a limit has its call reset, and the
 *   connection's other calls go on. One connection has at most 100
 *   calls open, and one more is refused in a way that says it can be
 *   retried. A call still open 60 seconds after
 *   `requestTimeoutSeconds` have passed since it began is reset,
 *   whatever it is waiting for; its operation may still commit. A
 *   connection closes after 30 seconds with no call open. If a header
 *   block was begun on it and not finished, or its client hasn't
 *   closed its side, the service closes it a second later. One whose
 *   client resets more than 1000 calls in a burst, or then more than
 *   33 a second, is closed.
 *
 * **Failures.** When a surface fails without answering, the caller
 * gets a 500 with `{"message": "Unexpected error."}`, and one that
 * had begun its answer has it cut off. Either is logged once, as a
 * `RequestFailureRecord`. An operation's failure is logged once too,
 * at `error`, with the runner's `FailureRecord` as the details. A
 * token check that fails is logged as jwt-tenant-auth's
 * `callerOrRefusal` does. A request that isn't well-formed, or is
 * over a limit, is logged at `warn` at most, by a fixed code and
 * never with what was sent.
 *
 * The same logger goes to every surface. Every line that goes
 * through it is cleaned, whichever part wrote it: anything in the
 * form of a signed JWT, and the value after the word `Bearer`, is
 * taken out, by the rules `callerOrRefusal` gives, and so is every
 * `postgres://` or `postgresql://` URL, whole, up to the next white
 * space or quote, leaving only the scheme. The host gives the
 * database driver, and every dependency that takes a logger or a
 * notice handler, the service's logger or none. Database notices are
 * dropped. A line a dependency writes straight to the console isn't
 * seen, and so isn't cleaned.
 *
 * Leaves to the surfaces: checking the token on their own paths
 * before they read a body, with the token check the host gives them,
 * refusing in their own form, the MCP challenges, holding a body to
 * `maxRequestBodyBytes`, keeping the body of their own 401 within
 * 1 KiB, and answering operations and their failures.
 */
export interface RunningService {
  /** The HTTP/1.1 port it took, or `null` if it serves none. */
  readonly http1Port: number | null;
  /** The HTTP/2 port it took, or `null` if it serves none. */
  readonly http2Port: number | null;
  /**
   * Stops taking connections and calls, lets the calls in flight
   * finish, and closes the database pool. A call still open after 6
   * seconds is cut off, and its operation may still have committed.
   * Resolves once all of it is closed, within 8 seconds, and never
   * rejects. That leaves 2 of the 10 seconds Cloud Run gives a
   * container to stop. Calling it again gives the same promise.
   */
  close(): Promise<void>;
}

/** One setting that `settingsFromEnvironment` reads. */
export interface SettingDescription {
  /** Its name in `ServiceSettings`. */
  readonly setting: Exclude<keyof ServiceSettings, 'mode' | 'logger'>;
  /** The environment variable it is read from. */
  readonly variable: string;
  /**
   * Whether the service refuses to start without it, whatever else is
   * set. It is false for both ports, but the service needs a port:
   * `HTTP1_PORT`, `HTTP2_PORT` or both, or else the platform's
   * `PORT`, which then is the HTTP/1.1 port. When either of the two
   * is set, `PORT` is ignored.
   *
   * For `signInApp` it is true exactly when the service's admin UI is
   * on, since a service started from the environment is in
   * production.
   */
  readonly required: boolean;
  /**
   * Whether its value holds a credential, and so belongs in a secret
   * store: true for the two database URLs and false for the rest.
   */
  readonly secret: boolean;
}

/** One thing wrong with a service's configuration. */
export interface ConfigurationProblem {
  /**
   * What it is about: a field of `ServiceSettings` or
   * `HostedServiceDefinition`, such as `publicAddress` or
   * `surfaces.grpc`, or, from `settingsFromEnvironment`, the
   * variable, such as `PUBLIC_ADDRESS`.
   */
  readonly name: string;
  /**
   * Names it again and says what is wrong. It never repeats the value
   * given. Written for people and may change; match on `name`.
   */
  readonly message: string;
}
