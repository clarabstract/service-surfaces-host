/** The most bytes of page file bodies one process sends in a span. */
export const PAGE_FILE_BYTES_PER_SPAN = 64 * 1024 * 1024;
export const PAGE_FILE_SPAN_MS = 10 * 60 * 1000;

/** How much of the admin UI's page strangers can make a process send: its files are given to anyone, and aren't small. */
export interface PageFileBudget {
  /** Counts a file whole, or refuses it. Says of the first refusal in a span that it is. */
  take(bytes: number): 'counted' | 'refused' | 'refused first';
}

/**
 * A budget for spans that follow one another from when `now` was 0. Once a
 * file doesn't fit in what is left of a span, the span takes no more, not
 * even a smaller one, so a page isn't given in part for the rest of it.
 */
export function createPageFileBudget(now: () => number = () => performance.now(), limit = PAGE_FILE_BYTES_PER_SPAN): PageFileBudget {
  let span = -1;
  let sent = 0;
  let spent = false;
  return {
    take(bytes) {
      const current = Math.floor(now() / PAGE_FILE_SPAN_MS);
      if (current !== span) [span, sent, spent] = [current, 0, false];
      if (spent) return 'refused';
      if (sent >= limit || sent + bytes > limit) {
        spent = true;
        return 'refused first';
      }
      sent += bytes;
      return 'counted';
    },
  };
}

/** The process's one budget, whatever it runs. `performance.now()` counts from the process's start. */
export const processPageFileBudget = createPageFileBudget();
