import type { ConfigurationProblem } from './types.ts';

/**
 * A service's settings, or what its definition says to the host,
 * can't be used. The message holds every problem's `message`, each on
 * a line of its own, and no setting's value, so it is safe to log.
 */
export class ServiceConfigurationError extends Error {
  override readonly name: 'ServiceConfigurationError' = 'ServiceConfigurationError';
  /** Every problem found, at least one. */
  readonly problems: readonly ConfigurationProblem[];
  constructor(problems: readonly ConfigurationProblem[]) {
    super(problems.map((p) => p.message).join('\n'));
    this.problems = problems;
  }
}

/** Whether a value that may come from JSON is an object there: not null, and not a list. */
export const isObject = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Collects problems. Each message starts with the name it is about, and never holds the value given. */
export class Problems {
  readonly found: ConfigurationProblem[] = [];
  add(name: string, what: string): void {
    this.found.push({ name, message: `${name} ${what}` });
  }
  /** Throws them all, if there are any. */
  check(): void {
    if (this.found.length) throw new ServiceConfigurationError(this.found);
  }
}
