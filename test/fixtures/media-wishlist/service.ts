// media-wishlist-service, from its spec (schema.graphql, entities/item.yaml):
// one handler per operation, plain parameterized SQL through the
// transaction each handler is given. No handler names the tenant: the
// transaction is already confined to it, and tenant_id defaults to it.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TransactionSql } from 'postgres';
import { declaredError, decodeId, encodeId, IDEMPOTENCY_KEY_TABLE_SQL, newId, type Handler } from '../../../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'media-wishlist';
export const SCHEMA_FILES = [path.join(here, 'schema.graphql'), path.join(here, 'framework.graphql')];

/** The item table's SQL and the runner's idempotency key table, for the given service login. */
export function itemTableSql(serviceLogin: string): string {
  return (readFileSync(path.join(here, 'item.sql'), 'utf8') + IDEMPOTENCY_KEY_TABLE_SQL).replaceAll(':service_login', serviceLogin);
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

const notFound = () => declaredError('NotFound', { message: 'No item has this ID.' });

const addItem: Handler<{ title: string; kind: string }> = async ({ tx, args }) => {
  const [created] = await tx<ItemRow[]>`
    insert into item (id, title, kind) values (${newId()}, ${args.title}, ${args.kind.toLowerCase()})
    on conflict do nothing
    returning id, title, kind, status`;
  if (created) return { item: toItem(created) };
  const [existing] = await tx<ItemRow[]>`select id, title, kind, status from item where title = ${args.title}`;
  return {
    item: null,
    errors: [declaredError('TitleTaken', { message: 'An item with exactly this title is already on the list.', item: toItem(existing!) })],
  };
};

/**
 * Pages in creation order (IDs are UUIDv7). The cursor is the wire-form ID of
 * the last item on the page before; one that isn't is an unexpected failure,
 * since a handler has no way to report bad input.
 */
const items: Handler<{ statuses?: string[] | null; first?: number | null; after?: string | null }> = async ({ tx, args }) => {
  const limit = Math.min(Math.max(args.first ?? DEFAULT_PAGE, 0), MAX_PAGE);
  let after: string | null = null;
  if (args.after != null) {
    after = decodeId(args.after) ?? null;
    if (after === null) throw new Error('the cursor is not an item ID');
  }
  const statuses = args.statuses?.map((s) => s.toLowerCase()) ?? null;
  const rows = await tx<ItemRow[]>`
    select id, title, kind, status from item
    where (${statuses === null}::boolean or status = any(${statuses ?? []}::text[]))
      and (${after}::uuid is null or id > ${after}::uuid)
    order by id
    limit ${limit + 1}`;
  const page = rows.slice(0, limit);
  const next = rows.length > limit && page.length ? encodeId(page.at(-1)!.id) : null;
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
  markItem(tx, args.id, 'searching', () => declaredError('SearchingAfterObtained', { message: 'The item is obtained, so it can’t be marked searching.' }));

const markItemObtaining: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtaining', () => declaredError('ObtainingAfterObtained', { message: 'The item is obtained, so it can’t be marked obtaining.' }));

const markItemObtained: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtained', () => declaredError('AlreadyObtained', { message: 'The item is already obtained.' }));

export const handlers: Record<string, Handler> = {
  addItem,
  items,
  removeItem,
  markItemSearching,
  markItemObtaining,
  markItemObtained,
};

/**
 * The Connect service descriptor, from the contract connect-surface's
 * generator wrote (`proto/`) and `buf generate` turned into code (`gen/`):
 * `npm run contract:fixture` writes both again after a schema change.
 */
export { MediaWishlistService } from './gen/media_wishlist_pb.js';
