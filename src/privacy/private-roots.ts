/**
 * THE list of where real mail data may live in this repository: one root, `private/`, with the repository's tree
 * mirrored inside it (private/corpus/, private/docs/, private/evals/triage/, ...). Read by the write guard
 * (src/privacy/git-ignored.ts) and by the control test (test/unit/no-real-data-tracked.test.ts), which also checks
 * that `.gitignore` ignores every entry and that every directory `.gitignore` lists for real data is an entry here.
 *
 * Private-ness is a place, never a file name: nothing outside these roots is real data because of what it is called.
 * Repository-relative directories, each ending in `/`.
 */
export const PRIVATE_ROOTS = ['private/'] as const;

/** `rel` (repository-relative, `/`-separated) is a root itself or inside one. */
export function underPrivateRoot(rel: string): boolean {
  const path = rel.endsWith('/') ? rel : `${rel}/`;
  return PRIVATE_ROOTS.some((root) => path.startsWith(root));
}
