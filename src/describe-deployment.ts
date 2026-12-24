import { ADMIN_UI_PATHS } from 'admin-ui-surface';
import { describeService } from 'graphql-command-runner';
import { readHostPart, runnerDefinition } from './definition.ts';
import { Problems } from './errors.ts';
import { describedSettings } from './environment.ts';
import { AUDIENCE_PATH } from './login-discovery.ts';
import type { DeploymentDescription, HostedServiceDefinition } from './types.ts';

/**
 * Describes a service without starting it, for a setup that puts it
 * online. It is told which service by being given the value the
 * service's own module exports (see `HostedService`); it finds and
 * loads nothing itself.
 *
 * Needs no handlers, settings, database or network, reads no
 * environment variable, and gives no way to run an operation. It
 * never looks at `handlers` if there are any, so a service it
 * describes can still be refused by `startService`. The same service
 * always gives an equal description.
 *
 * Importing the service's module runs the service's code. So do that,
 * and call this, in a process that holds none of the setup's
 * credentials, and pass the description on as JSON.
 *
 * @throws {ServiceDefinitionError} The runner's own error, unchanged:
 *   the definition has a problem that the runner's `describeService`
 *   finds.
 * @throws {ServiceConfigurationError} `surfaces`, `adminUi` or
 *   `connectService` breaks a rule `HostedServiceDefinition` gives.
 *
 * Doing something with the description, and running the service's
 * migrations, which it says nothing about, are the setup's.
 */
export function describeDeployment(service: HostedServiceDefinition): DeploymentDescription {
  const problems = new Problems();
  const { surfaces, adminUi } = readHostPart(service, problems);
  problems.check();
  const { name, scopes, roles } = describeService(runnerDefinition(service));
  const schemas = service.schemas === undefined ? ['public'] : service.schemas;
  return {
    name,
    scopes: { read: scopes.read, write: scopes.write },
    roles: roles.map((role) => ({ name: role.name, description: role.description })),
    audiencePath: AUDIENCE_PATH,
    surfaces: [...surfaces],
    adminUi: adminUi ? { signInReturnPath: ADMIN_UI_PATHS.signInReturn } : null,
    // Unchecked, as the contract says: something that isn't a list goes on as it is.
    schemas: Array.isArray(schemas) ? [...(schemas as readonly string[])] : schemas,
    settings: describedSettings(adminUi),
  };
}
