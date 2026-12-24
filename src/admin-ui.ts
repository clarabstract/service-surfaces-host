import type { IncomingMessage, ServerResponse } from 'node:http';
import { ADMIN_UI_PATHS, createAdminUiSurface, type AdminUiSurfaceOptions } from 'admin-ui-surface';
import type { FailureLogger } from 'jwt-tenant-auth';
import { answerAndClose, requestPath } from 'node-http-refusal';
import { cutOffAnswer } from './cut-off.ts';
import { PAGE_FILE_SPAN_MS, processPageFileBudget, type PageFileBudget } from './page-file-budget.ts';
import type { Mount } from './router.ts';
import { answeredWithoutToken } from './tokenless-calls.ts';

/** How long a page file's answer may take, on either protocol: a slow line may need it. */
export const PAGE_FILE_ANSWER_MS = 60_000;

const PREFIX = `${ADMIN_UI_PATHS.page}/` as const;
const OWN_PATHS: readonly (string | null)[] = [ADMIN_UI_PATHS.signIn, ADMIN_UI_PATHS.description];

/** The size of the page file a GET of each path is answered with, or undefined for any other path: the rules are `AdminUiSurface`'s. */
function pageFileSizes(files: AdminUiSurfaceOptions['files']): (path: string | null) => number | undefined {
  const sizes = new Map(Object.entries(files).map(([path, { body }]) => [PREFIX + path, Buffer.byteLength(body)]));
  const page = sizes.get(`${PREFIX}index.html`);
  return (path) => {
    if (path === null || OWN_PATHS.includes(path)) return undefined;
    const inPage = path === ADMIN_UI_PATHS.page || (path.startsWith(PREFIX) && !path.slice(path.lastIndexOf('/')).includes('.'));
    return sizes.get(path) ?? (inPage ? page : undefined);
  };
}

/**
 * The admin UI at its two addresses, held to the host's limits on what is
 * given without a token. admin-ui-surface answers everything but a page file
 * over the budget.
 */
export function adminUiMounts(
  options: AdminUiSurfaceOptions & { readonly logger: FailureLogger },
  /** For tests: the process's own budget and the constant above when left out. */
  { budget = processPageFileBudget, answerMs = PAGE_FILE_ANSWER_MS }: { readonly budget?: PageFileBudget; readonly answerMs?: number } = {},
): Mount[] {
  const surface = createAdminUiSurface(options);
  const pageFileSize = pageFileSizes(options.files);

  const handle = (req: IncomingMessage, res: ServerResponse): void | Promise<void> => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const path = requestPath(req.url);
      if (path === ADMIN_UI_PATHS.signIn) answeredWithoutToken();
      const size = pageFileSize(path);
      if (size !== undefined) {
        // A HEAD sends no body, so there is nothing to count.
        const taken = req.method === 'GET' ? budget.take(size) : 'counted';
        if (taken !== 'counted') {
          if (taken === 'refused first') options.logger.warn('the admin page is refused for now: this process has sent as much of its files as it may', { code: 'page_file_limit' });
          answeredWithoutToken();
          return answerAndClose(req, res, 503, { 'retry-after': String(PAGE_FILE_SPAN_MS / 1000) });
        }
        // The surface answers a page file at once, so its answer begins now.
        cutOffAnswer(req, res, answerMs);
      }
    }
    return surface.handle(req, res);
  };
  return [
    { surface: null, path: ADMIN_UI_PATHS.page, handle },
    { surface: null, pathPrefix: PREFIX, handle },
  ];
}
