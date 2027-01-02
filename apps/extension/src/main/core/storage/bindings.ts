import type { AuthRequestToken } from '@xh/contracts';

type Job = { postId: string; saveId: string; sha256: string };

export interface Binding {
  token: AuthRequestToken;
  migration?: { id: string; reverse: boolean };
  pendingMutation?: string;
  // Committed before dispatch. Never persist an archive batch or post text here.
  pendingRecall?: {
    pairingId: string;
    authorityEpoch: number;
    mutationId: string;
    op: 'update' | 'import';
    requiresImport: boolean;
    requestDigest: string;
  };
  media?: {
    id: string; reverse: boolean; total: number; index: number; parts?: number;
    queue: Job[];
    failed?: Job[];
  };
}

// Extension origin only. Content scripts cannot read grants via chrome.storage.local.
export async function binding(partitionId: string, next?: Binding) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('xh_pairings', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('bindings');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<Binding | undefined>((resolve, reject) => {
      const tx = db.transaction('bindings', next ? 'readwrite' : 'readonly');
      const store = tx.objectStore('bindings');
      if (next) store.put(next, partitionId);
      const req = store.get(partitionId);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
