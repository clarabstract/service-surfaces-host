// A service with links between entities and no tables of its own.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId, type Handler } from '../../../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'library';
export const SCHEMA_FILES = [path.join(here, 'schema.graphql'), path.join(here, '..', 'media-wishlist', 'framework.graphql')];

export const BOOK_ID = newId();
export const SHELF_IDS = [newId(), newId()] as const;

/** How many times the handler ran. */
export const calls = { book: 0 };

const book: Handler<{ wholeShelves: boolean }> = ({ args }) => {
  calls.book++;
  const shelf = (id: string) => (args.wholeShelves ? { id, name: `Shelf ${id}` } : id);
  return { id: BOOK_ID, title: 'Dune', shelf: shelf(SHELF_IDS[0]), alsoOn: SHELF_IDS.map(shelf) };
};

export const handlers: Record<string, Handler> = { book };
