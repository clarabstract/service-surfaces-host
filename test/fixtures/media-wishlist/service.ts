// media-wishlist-service, from its spec (schema.graphql, entities/item.yaml):
// one handler per operation, plain parameterized SQL through the
// transaction each handler is given. No handler names the tenant: the
// transaction is already confined to it, and tenant_id defaults to it.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TransactionSql } from 'postgres';
import { BadInputError, IDEMPOTENCY_KEY_TABLE_SQL, newId, type Handler, type HostedService } from '../../../src/index.ts';
import { MediaWishlistService } from './gen/media_wishlist_pb.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'media-wishlist';
const read = (...file: string[]) => readFileSync(path.join(here, ...file), 'utf8');

/** The item table's SQL and the runner's idempotency key table, as a deployment setup would run them, for the given service login. */
export function itemTableSql(serviceLogin: string): string {
  return `${read('item.sql').replaceAll(':service_login', serviceLogin)}
${IDEMPOTENCY_KEY_TABLE_SQL}
GRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${serviceLogin};`;
}

interface ItemRow {
  id: string;
  title: string;
  kind: string;
  status: string;
}

const toItem = (row: ItemRow) => ({ id: row.id, title: row.title, kind: row.kind.toUpperCase(), status: row.status.toUpperCase() });

const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

const notFound = () => ({ __typename: 'NotFound', message: 'No item has this ID.' });

const addItem: Handler<{ title: string; kind: string }> = async ({ tx, args }) => {
  const [created] = await tx<ItemRow[]>`
    insert into item (id, title, kind) values (${newId()}, ${args.title}, ${args.kind.toLowerCase()})
    on conflict do nothing
    returning id, title, kind, status`;
  if (created) return { item: toItem(created) };
  const [existing] = await tx<ItemRow[]>`select id, title, kind, status from item where title = ${args.title}`;
  return {
    item: null,
    errors: [{ __typename: 'TitleTaken', message: 'An item with exactly this title is already on the list.', item: toItem(existing!) }],
  };
};

/**
 * Pages in creation order (IDs are UUIDv7). The cursor is the last item on the
 * page before; one that isn't is bad input.
 */
const items: Handler<{ statuses?: string[] | null; first?: number | null; after?: string | null }> = async ({ tx, args }) => {
  const limit = Math.min(Math.max(args.first ?? DEFAULT_PAGE, 0), MAX_PAGE);
  const after = args.after ?? null;
  if (after !== null && !/^[0-9a-f-]{36}$/.test(after)) throw new BadInputError('after is not a cursor this operation gave.');
  const statuses = args.statuses?.map((s) => s.toLowerCase()) ?? null;
  const rows = await tx<ItemRow[]>`
    select id, title, kind, status from item
    where (${statuses === null}::boolean or status = any(${statuses ?? []}::text[]))
      and (${after}::uuid is null or id > ${after}::uuid)
    order by id
    limit ${limit + 1}`;
  const page = rows.slice(0, limit);
  const next = rows.length > limit && page.length ? page.at(-1)!.id : null;
  return { items: page.map(toItem), next };
};

const removeItem: Handler<{ id: string }> = async ({ tx, args }) => {
  const [removed] = await tx<{ id: string }[]>`delete from item where id = ${args.id} returning id`;
  return removed ? { id: removed.id } : { id: null, errors: [notFound()] };
};

/** Moves an item to `to` unless it is obtained; `whenObtained` is the declared error for that case. */
async function markItem(tx: TransactionSql, id: string, to: string, whenObtained: () => { __typename: string; message: string }) {
  const [updated] = await tx<ItemRow[]>`
    update item set status = ${to} where id = ${id} and status <> 'obtained'
    returning id, title, kind, status`;
  if (updated) return { item: toItem(updated) };
  const [existing] = await tx<{ status: string }[]>`select status from item where id = ${id}`;
  return { item: null, errors: [existing ? whenObtained() : notFound()] };
}

const markItemSearching: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'searching', () => ({ __typename: 'SearchingAfterObtained', message: 'The item is obtained, so it can’t be marked searching.' }));

const markItemObtaining: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtaining', () => ({ __typename: 'ObtainingAfterObtained', message: 'The item is obtained, so it can’t be marked obtaining.' }));

const markItemObtained: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtained', () => ({ __typename: 'AlreadyObtained', message: 'The item is already obtained.' }));

export const handlers: Record<string, Handler> = {
  addItem,
  items,
  removeItem,
  markItemSearching,
  markItemObtaining,
  markItemObtained,
};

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

/**
 * The service, as its package's main entry would export it. The Connect
 * descriptor is from the contract connect-surface's generator wrote
 * (`proto/`) and `buf generate` turned into code (`gen/`):
 * `npm run contract:fixture` writes both again after a schema change.
 */
export const service: HostedService = {
  name: SERVICE_NAME,
  schema: read('schema.graphql'),
  entitySpecs: [read('entities', 'item.yaml')],
  documents: DOCUMENTS,
  connectService: MediaWishlistService,
  handlers,
};

export { MediaWishlistService };
