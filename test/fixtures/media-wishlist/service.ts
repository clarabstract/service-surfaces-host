// media-wishlist-service on this slice: addItem is built, and every other
// operation in its schema is a notBuilt() stand-in, so the one-to-one match
// between operations and handlers still holds.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { declaredError, newId, notBuilt, type Handler } from '../../../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'media-wishlist';
export const SCHEMA_FILES = [path.join(here, 'schema.graphql'), path.join(here, 'framework.graphql')];

/** The item table's SQL, for the given service login. */
export function itemTableSql(serviceLogin: string): string {
  return readFileSync(path.join(here, 'item.sql'), 'utf8').replaceAll(':service_login', serviceLogin);
}

interface ItemRow {
  id: string;
  title: string;
  kind: string;
  status: string;
}

const toItem = (row: ItemRow) => ({ id: row.id, title: row.title, kind: row.kind.toUpperCase(), status: row.status.toUpperCase() });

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

export const handlers: Record<string, Handler> = {
  addItem,
  items: notBuilt(),
  removeItem: notBuilt(),
  markItemSearching: notBuilt(),
  markItemObtaining: notBuilt(),
  markItemObtained: notBuilt(),
};
