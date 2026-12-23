// A service with links between entities and no tables of its own.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId, type Handler, type HostedService } from '../../../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...file: string[]) => readFileSync(path.join(here, ...file), 'utf8');

export const SERVICE_NAME = 'library';

export const BOOK_ID = newId();
export const SHELF_IDS = [newId(), newId()] as const;

/** How many times the handler ran. */
export const calls = { book: 0 };

const book: Handler<{ wholeShelves: boolean }> = ({ args }) => {
  calls.book++;
  const shelf = (id: string) => (args.wholeShelves ? { id, name: `Shelf ${id}` } : id);
  return { id: BOOK_ID, title: 'Dune', shelf: shelf(SHELF_IDS[0]), alsoOn: SHELF_IDS.map(shelf) };
};

const shelf: Handler = () => ({ id: SHELF_IDS[0], name: 'Hall' });

/** Connect needs a generated descriptor, which this fixture doesn't have. */
export const service: HostedService = {
  name: SERVICE_NAME,
  schema: read('schema.graphql'),
  entitySpecs: [read('entities', 'shelf.yaml'), read('entities', 'book.yaml')],
  documents: { 'book-v1': 'query Book($whole: Boolean!) { book(wholeShelves: $whole) { id title shelf { id } alsoOn { id } } }' },
  surfaces: { connect: false },
  handlers: { book, shelf },
};
