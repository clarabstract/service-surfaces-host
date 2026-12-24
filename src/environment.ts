import { isObject, Problems } from './errors.ts';
import type { ServiceSettings, SettingDescription } from './types.ts';

interface Variable extends SettingDescription {
  readonly form: 'text' | 'list' | 'object' | 'digits';
}

/** Every setting read from the environment, in the order they are described. */
const VARIABLES: readonly Variable[] = [
  { setting: 'databaseUrl', variable: 'DATABASE_URL', required: true, secret: true, form: 'text' },
  { setting: 'directDatabaseUrl', variable: 'DIRECT_DATABASE_URL', required: true, secret: true, form: 'text' },
  { setting: 'publicAddress', variable: 'PUBLIC_ADDRESS', required: true, secret: false, form: 'text' },
  { setting: 'trustedIssuers', variable: 'TRUSTED_ISSUERS', required: true, secret: false, form: 'list' },
  { setting: 'http1Port', variable: 'HTTP1_PORT', required: false, secret: false, form: 'digits' },
  { setting: 'http2Port', variable: 'HTTP2_PORT', required: false, secret: false, form: 'digits' },
  { setting: 'maxRequestBodyBytes', variable: 'MAX_REQUEST_BODY_BYTES', required: false, secret: false, form: 'digits' },
  { setting: 'requestTimeoutSeconds', variable: 'REQUEST_TIMEOUT_SECONDS', required: false, secret: false, form: 'digits' },
  // Needed only while the admin UI is on, which only the service's definition says.
  { setting: 'signInApp', variable: 'SIGN_IN_APP', required: false, secret: false, form: 'object' },
];

/** The settings as `describeDeployment` gives them, for a service whose admin UI is on or off. */
export function describedSettings(adminUi: boolean): SettingDescription[] {
  return VARIABLES.map(({ setting, variable, required, secret }) => ({ setting, variable, required: required || (setting === 'signInApp' && adminUi), secret }));
}

/**
 * Reads a service's settings from environment variables, for its
 * start file:
 *
 * ```ts
 * await startService(service, settingsFromEnvironment(process.env));
 * ```
 *
 * | Variable | Setting | Value |
 * | --- | --- | --- |
 * | `DATABASE_URL` | `databaseUrl` | as is |
 * | `DIRECT_DATABASE_URL` | `directDatabaseUrl` | as is |
 * | `PUBLIC_ADDRESS` | `publicAddress` | as is |
 * | `TRUSTED_ISSUERS` | `trustedIssuers` | a JSON list |
 * | `HTTP1_PORT` | `http1Port` | digits |
 * | `HTTP2_PORT` | `http2Port` | digits |
 * | `MAX_REQUEST_BODY_BYTES` | `maxRequestBodyBytes` | digits |
 * | `REQUEST_TIMEOUT_SECONDS` | `requestTimeoutSeconds` | digits |
 * | `SIGN_IN_APP` | `signInApp` | a JSON object |
 *
 * The first four are required. `SIGN_IN_APP` is needed too by a
 * service whose admin UI is on, but this function isn't told the
 * service, so it is `startService` that refuses without it. It looks
 * like this:
 * `{"issuer":"https://example.eu.auth0.com/","clientId":"abc123"}`.
 * A variable that is empty or only white space counts as missing.
 *
 * When neither `HTTP1_PORT` nor `HTTP2_PORT` is there, `PORT`, which
 * Cloud Run sets, is the HTTP/1.1 port. So a service that should
 * speak HTTP/2 there, which native gRPC needs, is given `HTTP2_PORT`
 * with the container's port, and `PORT` is then ignored.
 *
 * No variable gives the mode, so a service started this way is in
 * production. To run one for development or tests, its start file
 * adds `mode` to the result in code. `logger` is added the same way.
 *
 * Reads only `environment`, and only these names. It checks that the
 * values can be read; `startService` checks the rest.
 *
 * @throws {ServiceConfigurationError} A required variable is missing,
 *   or one isn't in the form above. It names every such variable.
 *
 * Creating the variables and their values is the deployment setup's.
 */
export function settingsFromEnvironment(environment: { readonly [variable: string]: string | undefined }): ServiceSettings {
  const problems = new Problems();
  /** A variable's text, or undefined when it counts as missing. */
  const textOf = (variable: string): string | undefined => {
    const text = environment[variable];
    return text === undefined || text.trim() === '' ? undefined : text;
  };
  const digits = (variable: string, text: string): number | undefined => {
    if (/^[0-9]+$/.test(text)) return Number(text);
    problems.add(variable, 'must be a whole number, written in digits alone');
    return undefined;
  };

  const settings: Record<string, unknown> = {};
  for (const { setting, variable, required, form } of VARIABLES) {
    const text = textOf(variable);
    if (text === undefined) {
      if (required) problems.add(variable, 'is missing');
    } else if (form === 'text') settings[setting] = text;
    else if (form === 'digits') settings[setting] = digits(variable, text);
    else {
      // What JSON.parse throws can quote the text, so only that it failed is said.
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = undefined;
      }
      if (form === 'list' ? Array.isArray(value) : isObject(value)) settings[setting] = value;
      else problems.add(variable, form === 'list' ? 'must be a JSON list' : 'must be a JSON object');
    }
  }
  if (textOf('HTTP1_PORT') === undefined && textOf('HTTP2_PORT') === undefined) {
    const port = textOf('PORT');
    if (port !== undefined) settings['http1Port'] = digits('PORT', port);
  }
  problems.check();
  return settings as unknown as ServiceSettings;
}
