import { currentDeclaration, declareWrite } from '../../src/record/provenance.js';
import { FIXTURE_WRITES } from './in-memory.repositories.js';

const WRITES = new Set(['insert', 'updateById', 'updateWithRetry']);

/**
 * A record repository whose writes, when nothing declared them, are declared as the test's own fixtures. For tests
 * whose subject is not provenance (the repository contract, the planner, the inbox): production code under test that
 * declares its own writes (a note, the planner) still wins. The refusal itself is tested on a repository without it.
 */
export function asFixture<T extends object>(repo: T): T {
  return new Proxy(repo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof prop !== 'string' || !WRITES.has(prop) || typeof value !== 'function')
        return value;
      const fn = value as (...a: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) =>
        currentDeclaration()
          ? fn.apply(target, args)
          : declareWrite(FIXTURE_WRITES, () => fn.apply(target, args));
    },
  });
}
