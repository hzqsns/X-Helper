// Transient verified reverse chunks. IDB commits each checkpoint before the next request.
async function run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('xh_reverse_parts', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('parts');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('parts', mode);
      const req = operation(tx.objectStore('parts'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export const downloadCache = {
  load: (id: string, index: number) =>
    run<{ bytes: Uint8Array<ArrayBuffer>; digest: string } | undefined>('readonly', store => store.get([id, index])),
  async save(id: string, index: number, bytes: Uint8Array<ArrayBuffer>, digest: string) {
    await run('readwrite', store => store.put({ bytes, digest }, [id, index]));
  },
  async clear(id: string) {
    await run('readwrite', store => store.delete(IDBKeyRange.bound([id, 0], [id, 4096])));
  },
};
