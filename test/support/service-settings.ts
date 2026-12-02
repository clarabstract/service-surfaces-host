// The fixture service's settings and tokens, shared by the db tests.
import type { LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { newWireId, type ServiceSettings } from '../../src/index.ts';
import { MediaWishlistService, SCHEMA_FILES, SERVICE_NAME, handlers } from '../fixtures/media-wishlist/service.ts';
import { ROLES, type TestDatabase } from './cluster.ts';
import { memoryLogger } from './memory-logger.ts';

export const PUBLIC_BASE_URL = 'https://wishlist.example.test';
/** The service's one audience: its MCP endpoint's address. */
export const AUDIENCE = `${PUBLIC_BASE_URL}/mcp`;
export const READ = `${SERVICE_NAME}:read`;
export const WRITE = `${SERVICE_NAME}:write`;
export const DISCOVERY_PATH = '/.well-known/oauth-protected-resource/mcp';

const ITEM = 'id title kind status';
/** The GraphQL documents the service registers. */
export const DOCUMENTS = {
  'add-item-v1': `mutation AddItem($title: String!, $kind: ItemKind!) {
    addItem(title: $title, kind: $kind) { item { ${ITEM} } errors { __typename ... on Error { message } ... on TitleTaken { item { ${ITEM} } } } }
  }`,
  'items-v1': `query Items($statuses: [ItemStatus!], $first: Int, $after: Cursor) {
    items(statuses: $statuses, first: $first, after: $after) { items { ${ITEM} } next }
  }`,
  'remove-item-v1': `mutation RemoveItem($id: ID!) { removeItem(id: $id) { id errors { __typename ... on Error { message } } } }`,
  'mark-searching-v1': `mutation MarkSearching($id: ID!) { markItemSearching(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
  'mark-obtaining-v1': `mutation MarkObtaining($id: ID!) { markItemObtaining(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
  'mark-obtained-v1': `mutation MarkObtained($id: ID!) { markItemObtained(id: $id) { item { ${ITEM} } errors { __typename ... on Error { message } } } }`,
};

export interface TokenRequest {
  tenants: Record<string, string[]>;
  defaultTenant?: string;
  scopes?: string[];
  audience?: string;
  expiresIn?: number;
  userId?: string;
}

/** A token from the issuer for this service's audience, with both scopes unless told otherwise. */
export function tokens(issuer: Pick<LocalIssuer, 'issueToken'>) {
  return (request: TokenRequest) =>
    issuer.issueToken({
      audience: request.audience ?? AUDIENCE,
      userId: request.userId ?? newWireId(),
      tenants: request.tenants,
      scopes: request.scopes ?? [READ, WRITE],
      ...(request.defaultTenant ? { defaultTenant: request.defaultTenant } : {}),
      ...(request.expiresIn !== undefined ? { expiresIn: request.expiresIn } : {}),
    });
}

/**
 * Settings in test mode, which lets the token check list the local issuer
 * (plain http on loopback), with every surface on: what a service author
 * writes, and nothing per surface but the Connect descriptor.
 */
export function settingsFor(db: TestDatabase, issuer: LocalIssuer, overrides: Partial<ServiceSettings> = {}): ServiceSettings {
  return {
    serviceName: SERVICE_NAME,
    mode: 'test',
    schemaFiles: SCHEMA_FILES,
    handlers,
    database: { url: db.url(ROLES.service), max: 8 },
    tokenCheck: { trustedIssuers: [issuer.trustedIssuer] },
    publicBaseUrl: PUBLIC_BASE_URL,
    graphql: { registeredDocuments: DOCUMENTS },
    connect: { service: MediaWishlistService },
    logger: memoryLogger(),
    ...overrides,
  };
}
