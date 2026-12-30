import type { ExtensionDbBackend, ExtensionStoreSnapshot } from '@extension/main/core/storage/repositories';

function cloneValue<T>(v: T): T {
  return structuredClone(v);
}

/**
 * Deterministic transactional in-memory backend (used in Vitest & isolated MV3 sandbox tests),
 * with full atomic rollback on thrown error!
 */
export function createMemoryExtensionDbBackend(): ExtensionDbBackend {
  let committed: ExtensionStoreSnapshot = {
    ledgers: new Map(),
    bookmarks: new Map(),
    tombstones: new Map(),
    reminders: new Map(),
    footprints: new Map(),
    timelines: new Map(),
    appliedMutations: new Map(),
    reverseStaging: new Map(),
  };

  let queue = Promise.resolve();

  return {
    async read<T>(fn: (state: Readonly<ExtensionStoreSnapshot>) => T): Promise<T> {
      await queue;
      return cloneValue(fn(committed));
    },
    transact<T>(fn: (state: ExtensionStoreSnapshot) => T): Promise<T> {
      const next = queue.then(() => {
        const draft = cloneValue(committed);
        const out = fn(draft);
        committed = draft;
        return cloneValue(out);
      });
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}
