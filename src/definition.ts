import type { DescService } from '@bufbuild/protobuf';
import type { ServiceDefinition, Surface } from 'graphql-command-runner';
import type { Problems } from './errors.ts';
import type { HostedServiceDefinition } from './types.ts';

/** Every surface, in the order a description lists them. */
export const SURFACES: readonly Surface[] = ['graphql', 'rest', 'jsonrpc', 'connect', 'mcp'];

/** What the host reads of a service's definition itself. */
export interface HostPart {
  readonly surfaces: readonly Surface[];
  /** There whenever `connect` is on. */
  readonly connectService: DescService | undefined;
  /** Whether the admin UI is on. Never without GraphQL, which its page runs everything over. */
  readonly adminUi: boolean;
}

/** Checks `surfaces`, `adminUi` and `connectService`. */
export function readHostPart(service: HostedServiceDefinition, problems: Problems): HostPart {
  const on = new Set<Surface>(SURFACES);
  const switches: unknown = service?.surfaces === undefined ? {} : service.surfaces;
  if (switches === null || typeof switches !== 'object' || Array.isArray(switches)) {
    problems.add('surfaces', `must be an object of true or false by surface: ${SURFACES.join(', ')}`);
  } else {
    for (const [name, value] of Object.entries(switches)) {
      if (!(SURFACES as readonly string[]).includes(name)) problems.add(`surfaces.${name}`, `is not a surface: they are ${SURFACES.join(', ')}`);
      else if (value === false) on.delete(name as Surface);
      else if (value !== true && value !== undefined) problems.add(`surfaces.${name}`, 'must be true or false');
    }
    if (on.size === 0) problems.add('surfaces', 'switches every surface off, and at least one has to stay on');
  }

  const adminSwitch: unknown = service?.adminUi;
  if (adminSwitch !== undefined && typeof adminSwitch !== 'boolean') problems.add('adminUi', 'must be true or false');
  // A switch that is neither is one problem, and doesn't also ask for what the admin UI needs.
  const adminUi = (adminSwitch === undefined || adminSwitch === true) && on.has('graphql');

  let connectService: DescService | undefined;
  if (on.has('connect')) {
    const given = service?.connectService as Partial<DescService> | null | undefined;
    if (given === undefined) {
      problems.add('connectService', 'is missing: give the service descriptor buf generate wrote, or switch Connect off with surfaces: { connect: false }');
    } else if (given === null || typeof given !== 'object' || given.kind !== 'service' || typeof given.typeName !== 'string' || !Array.isArray(given.methods)) {
      problems.add('connectService', 'must be the service descriptor buf generate wrote from the contract');
    } else if (given.typeName === 'api' && on.has('rest')) {
      problems.add('connectService', 'has a type name whose path, /api/, is the REST surface\'s: give its protobuf contract a package');
    } else if (given.typeName === 'admin' && adminUi) {
      problems.add('connectService', "has a type name whose path, /admin/, is the admin UI's: give its protobuf contract a package");
    } else connectService = given as DescService;
  }
  return { surfaces: SURFACES.filter((s) => on.has(s)), connectService, adminUi };
}

/** What the runner is given of a definition, and never the handlers. A property that isn't there stays away. */
export function runnerDefinition(service: HostedServiceDefinition): ServiceDefinition {
  const { name, schema, entitySpecs, documents } = service ?? ({} as HostedServiceDefinition);
  return { name, schema, entitySpecs, ...(documents !== undefined ? { documents } : {}) };
}
