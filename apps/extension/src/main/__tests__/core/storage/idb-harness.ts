/**
 * W3C-compliant in-process transactional IndexedDB engine for `extension-main` Node Vitest runs.
 * Supports:
 * - Multi-version databases (`onupgradeneeded`, `VersionError` on downgrade, full `versionchange` rollback on `tx.abort()` / errors)
 * - Persistent database state across `db.close()` and subsequent `indexedDB.open()` calls (Service Worker restart simulation)
 * - Compound array-key `IDBIndex` (`['partitionId', '__xhRecallMd', '__xhRecallYear']`, `['partitionId', 'publishedMonth']`)
 * - Full W3C key comparison (`number < Date < string < binary < Array`), `IDBKeyRange` (`only`, `bound`, `lowerBound`, `upperBound`)
 * - `IDBCursorWithValue` & key cursors (`openCursor`, `openKeyCursor` in `'next'` and `'prev'`, `continue()`, `update()`)
 * - Strict `TransactionInactiveError` when issuing requests after yielding outside `onsuccess`, `ReadOnlyError`, and `ConstraintError`
 * - Telemetry counters (`getAllCallsByStore`, `indexGetAllCalls`, `pointGetCalls`, `cursorStepCalls`) and deterministic write-failure injection
 */

export type IdbPrimitiveKey = number | string | Date | Uint8Array;
export type IdbValidKey = IdbPrimitiveKey | readonly IdbValidKey[];

interface StoredIndexSpec {
  readonly name: string;
  readonly keyPath: string | readonly string[];
  readonly unique: boolean;
}

interface StoredRow {
  readonly key: IdbValidKey;
  readonly value: unknown;
}

interface StoredObjectStoreData {
  readonly name: string;
  readonly rows: Map<string, StoredRow>;
  readonly indexes: Map<string, StoredIndexSpec>;
}

interface StoredDatabaseData {
  readonly name: string;
  version: number;
  stores: Map<string, StoredObjectStoreData>;
}

export interface IdbHarnessStats {
  readonly getAllCallsByStore: Map<string, number>;
  readonly unboundGetAllCallsByStore: Map<string, number>;
  readonly indexGetAllCalls: Map<string, number>;
  readonly pointGetCallsByStore: Map<string, number>;
  readonly cursorStepsByStore: Map<string, number>;
  reset(): void;
}

export interface IdbHarnessController {
  readonly stats: IdbHarnessStats;
  injectFailNextPutOnStore(storeName: string): void;
  inspectDatabaseVersion(name: string): number | undefined;
  inspectStoreNames(name: string): readonly string[];
  inspectIndexNames(dbName: string, storeName: string): readonly string[];
  inspectRawStoreValues(dbName: string, storeName: string): readonly unknown[];
  uninstall(): void;
}

function makeDomException(message: string, name: string): DOMException {
  return new DOMException(message, name);
}

function keyTypeRank(key: IdbValidKey): number {
  if (typeof key === 'number') return 1;
  if (key instanceof Date) return 2;
  if (typeof key === 'string') return 3;
  if (key instanceof Uint8Array) return 4;
  return 5;
}

export function isValidIdbKey(raw: unknown): raw is IdbValidKey {
  if (typeof raw === 'number') return Number.isFinite(raw);
  if (typeof raw === 'string') return true;
  if (raw instanceof Date) return Number.isFinite(raw.getTime());
  if (raw instanceof Uint8Array) return true;
  if (ArrayBuffer.isView(raw)) return true;
  if (raw instanceof ArrayBuffer) return true;
  if (Array.isArray(raw)) {
    return raw.every(item => isValidIdbKey(item));
  }
  return false;
}

function normalizeIdbKey(raw: unknown): IdbValidKey {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw makeDomException('Invalid numeric key', 'DataError');
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw === 'string') return raw;
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) throw makeDomException('Invalid Date key', 'DataError');
    return new Date(raw.getTime());
  }
  if (raw instanceof Uint8Array) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw.slice(0));
  if (Array.isArray(raw)) {
    return raw.map(item => normalizeIdbKey(item));
  }
  throw makeDomException('Value is not a valid IndexedDB key', 'DataError');
}

export function compareIdbKeys(a: IdbValidKey, b: IdbValidKey): number {
  const rankA = keyTypeRank(a);
  const rankB = keyTypeRank(b);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;

  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (a instanceof Date && b instanceof Date) {
    const ta = a.getTime();
    const tb = b.getTime();
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const ca = a[i]!;
      const cb = b[i]!;
      if (ca !== cb) return ca < cb ? -1 : 1;
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareIdbKeys(a[i]!, b[i]!);
      if (cmp !== 0) return cmp;
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  return 0;
}

function encodeCanonicalKey(key: IdbValidKey): string {
  if (typeof key === 'number') return `n:${String(key)}`;
  if (key instanceof Date) return `d:${String(key.getTime())}`;
  if (typeof key === 'string') return `s:${JSON.stringify(key)}`;
  if (key instanceof Uint8Array) return `b:${Array.from(key).join(',')}`;
  return `a:[${key.map(item => encodeCanonicalKey(item)).join(',')}]`;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractSingleKeyPath(value: unknown, path: string): IdbValidKey | undefined {
  if (path === '') {
    return isValidIdbKey(value) ? normalizeIdbKey(value) : undefined;
  }
  const parts = path.split('.');
  let cur: unknown = value;
  for (const seg of parts) {
    if (!isObjectLike(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return isValidIdbKey(cur) ? normalizeIdbKey(cur) : undefined;
}

function extractIndexKey(
  value: unknown,
  keyPath: string | readonly string[],
): IdbValidKey | undefined {
  if (typeof keyPath === 'string') {
    return extractSingleKeyPath(value, keyPath);
  }
  const tuple: IdbValidKey[] = [];
  for (const path of keyPath) {
    const part = extractSingleKeyPath(value, path);
    if (part === undefined) return undefined;
    tuple.push(part);
  }
  return tuple;
}

class HarnessKeyRange {
  readonly lower: unknown;
  readonly upper: unknown;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;
  private readonly normLower: IdbValidKey | undefined;
  private readonly normUpper: IdbValidKey | undefined;

  constructor(
    lower: IdbValidKey | undefined,
    upper: IdbValidKey | undefined,
    lowerOpen: boolean,
    upperOpen: boolean,
  ) {
    if (lower !== undefined && upper !== undefined) {
      const cmp = compareIdbKeys(lower, upper);
      if (cmp > 0 || (cmp === 0 && (lowerOpen || upperOpen))) {
        throw makeDomException('Invalid IDBKeyRange bounds', 'DataError');
      }
    }
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
    this.normLower = lower;
    this.normUpper = upper;
  }

  includes(rawKey: unknown): boolean {
    const key = normalizeIdbKey(rawKey);
    if (this.normLower !== undefined) {
      const cmpLow = compareIdbKeys(key, this.normLower);
      if (cmpLow < 0 || (cmpLow === 0 && this.lowerOpen)) return false;
    }
    if (this.normUpper !== undefined) {
      const cmpHigh = compareIdbKeys(key, this.normUpper);
      if (cmpHigh > 0 || (cmpHigh === 0 && this.upperOpen)) return false;
    }
    return true;
  }

  static only(value: unknown): HarnessKeyRange {
    const k = normalizeIdbKey(value);
    return new HarnessKeyRange(k, k, false, false);
  }

  static lowerBound(lower: unknown, open = false): HarnessKeyRange {
    return new HarnessKeyRange(normalizeIdbKey(lower), undefined, Boolean(open), false);
  }

  static upperBound(upper: unknown, open = false): HarnessKeyRange {
    return new HarnessKeyRange(undefined, normalizeIdbKey(upper), false, Boolean(open));
  }

  static bound(
    lower: unknown,
    upper: unknown,
    lowerOpen = false,
    upperOpen = false,
  ): HarnessKeyRange {
    return new HarnessKeyRange(
      normalizeIdbKey(lower),
      normalizeIdbKey(upper),
      Boolean(lowerOpen),
      Boolean(upperOpen),
    );
  }
}

function matchesQuery(key: IdbValidKey, query: unknown): boolean {
  if (query === undefined || query === null) return true;
  if (query instanceof HarnessKeyRange) return query.includes(key);
  const target = normalizeIdbKey(query);
  return compareIdbKeys(key, target) === 0;
}

function cloneStoresMap(source: ReadonlyMap<string, StoredObjectStoreData>): Map<string, StoredObjectStoreData> {
  const out = new Map<string, StoredObjectStoreData>();
  for (const [name, store] of source.entries()) {
    const rows = new Map<string, StoredRow>();
    for (const [rk, row] of store.rows.entries()) {
      rows.set(rk, {
        key: structuredClone(row.key),
        value: structuredClone(row.value),
      });
    }
    const indexes = new Map<string, StoredIndexSpec>();
    for (const [ik, idx] of store.indexes.entries()) {
      indexes.set(ik, {
        name: idx.name,
        keyPath: Array.isArray(idx.keyPath) ? [...idx.keyPath] : idx.keyPath,
        unique: idx.unique,
      });
    }
    out.set(name, { name, rows, indexes });
  }
  return out;
}

class HarnessDomStringList {
  private readonly getItems: () => readonly string[];

  constructor(getItems: () => readonly string[]) {
    this.getItems = getItems;
  }

  get length(): number {
    return this.getItems().length;
  }

  contains(name: string): boolean {
    return this.getItems().includes(name);
  }

  item(index: number): string | null {
    return this.getItems()[index] ?? null;
  }

  [Symbol.iterator](): IterableIterator<string> {
    return [...this.getItems()][Symbol.iterator]();
  }
}

class HarnessRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  readyState: 'pending' | 'done' = 'pending';
  transaction: HarnessTransaction | null;
  onsuccess: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(tx: HarnessTransaction | null) {
    this.transaction = tx;
  }
}

class HarnessOpenRequest extends HarnessRequest<HarnessDatabase> {
  onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null = null;
  onblocked: ((ev: IDBVersionChangeEvent) => void) | null = null;
}

interface CursorEntry {
  readonly indexKey: IdbValidKey;
  readonly primaryKey: IdbValidKey;
  readonly encodedPrimaryKey: string;
}

class HarnessCursor {
  private readonly tx: HarnessTransaction;
  private readonly storeData: StoredObjectStoreData;
  private readonly req: HarnessRequest<HarnessCursor | null>;
  private readonly entries: readonly CursorEntry[];
  private readonly includeValue: boolean;
  readonly direction: IDBCursorDirection;
  private pos = 0;
  private gotValue = true;

  constructor(params: {
    tx: HarnessTransaction;
    storeData: StoredObjectStoreData;
    req: HarnessRequest<HarnessCursor | null>;
    entries: readonly CursorEntry[];
    direction: IDBCursorDirection;
    includeValue: boolean;
  }) {
    this.tx = params.tx;
    this.storeData = params.storeData;
    this.req = params.req;
    this.entries = params.entries;
    this.direction = params.direction;
    this.includeValue = params.includeValue;
  }

  get key(): IdbValidKey {
    return structuredClone(this.entries[this.pos]!.indexKey);
  }

  get primaryKey(): IdbValidKey {
    return structuredClone(this.entries[this.pos]!.primaryKey);
  }

  get value(): unknown {
    if (!this.includeValue) return undefined;
    const entry = this.entries[this.pos]!;
    const current = this.storeData.rows.get(entry.encodedPrimaryKey);
    return current ? structuredClone(current.value) : undefined;
  }

  continue(targetKey?: unknown): void {
    this.tx.ensureActive();
    if (!this.gotValue) {
      throw makeDomException('Cursor is already iterating', 'InvalidStateError');
    }
    this.gotValue = false;
    const target = targetKey !== undefined ? normalizeIdbKey(targetKey) : undefined;
    this.tx.recordCursorStep(this.storeData.name);

    this.tx.enqueueExistingRequest(this.req, () => {
      let nextPos = this.pos + 1;
      if (target !== undefined) {
        const isPrev = this.direction === 'prev' || this.direction === 'prevunique';
        while (nextPos < this.entries.length) {
          const cmp = compareIdbKeys(this.entries[nextPos]!.indexKey, target);
          if (isPrev ? cmp <= 0 : cmp >= 0) break;
          nextPos += 1;
        }
      }
      while (
        nextPos < this.entries.length &&
        !this.storeData.rows.has(this.entries[nextPos]!.encodedPrimaryKey)
      ) {
        nextPos += 1;
      }
      if (nextPos >= this.entries.length) {
        return null;
      }
      this.pos = nextPos;
      this.gotValue = true;
      return this;
    });
  }

  update(newValue: unknown): HarnessRequest<IdbValidKey> {
    this.tx.ensureWritable();
    if (!this.includeValue || !this.gotValue) {
      throw makeDomException('Cannot update key-only or inactive cursor', 'InvalidStateError');
    }
    const entry = this.entries[this.pos]!;
    return this.tx.scheduleRequest(() => {
      this.tx.checkInjectedPutFailure(this.storeData.name);
      this.tx.validateUniqueIndexesForWrite(this.storeData, entry.encodedPrimaryKey, newValue);
      this.storeData.rows.set(entry.encodedPrimaryKey, {
        key: structuredClone(entry.primaryKey),
        value: structuredClone(newValue),
      });
      return structuredClone(entry.primaryKey);
    });
  }

  delete(): HarnessRequest<undefined> {
    this.tx.ensureWritable();
    if (!this.includeValue || !this.gotValue) {
      throw makeDomException('Cannot delete from key-only or inactive cursor', 'InvalidStateError');
    }
    const entry = this.entries[this.pos]!;
    return this.tx.scheduleRequest(() => {
      this.storeData.rows.delete(entry.encodedPrimaryKey);
      return undefined;
    });
  }
}

class HarnessIndex {
  readonly name: string;
  readonly keyPath: string | readonly string[];
  readonly unique: boolean;
  readonly multiEntry = false;
  private readonly tx: HarnessTransaction;
  private readonly storeData: StoredObjectStoreData;

  constructor(tx: HarnessTransaction, storeData: StoredObjectStoreData, spec: StoredIndexSpec) {
    this.tx = tx;
    this.storeData = storeData;
    this.name = spec.name;
    this.keyPath = spec.keyPath;
    this.unique = spec.unique;
  }

  private buildSortedEntries(query: unknown, direction: IDBCursorDirection = 'next'): CursorEntry[] {
    const matched: CursorEntry[] = [];
    for (const [encPk, row] of this.storeData.rows.entries()) {
      const idxKey = extractIndexKey(row.value, this.keyPath);
      if (idxKey === undefined) continue;
      if (!matchesQuery(idxKey, query)) continue;
      matched.push({
        indexKey: idxKey,
        primaryKey: row.key,
        encodedPrimaryKey: encPk,
      });
    }
    const reverse = direction === 'prev' || direction === 'prevunique';
    matched.sort((a, b) => {
      const c1 = compareIdbKeys(a.indexKey, b.indexKey);
      if (c1 !== 0) return reverse ? -c1 : c1;
      const c2 = compareIdbKeys(a.primaryKey, b.primaryKey);
      return reverse ? -c2 : c2;
    });
    if (direction === 'nextunique' || direction === 'prevunique') {
      const deduped: CursorEntry[] = [];
      for (const item of matched) {
        const last = deduped[deduped.length - 1];
        if (!last || compareIdbKeys(last.indexKey, item.indexKey) !== 0) {
          deduped.push(item);
        }
      }
      return deduped;
    }
    return matched;
  }

  get(query: unknown): HarnessRequest<unknown> {
    this.tx.ensureActive();
    if (query === undefined) throw makeDomException('Key required', 'DataError');
    return this.tx.scheduleRequest(() => {
      const entries = this.buildSortedEntries(query, 'next');
      const first = entries[0];
      if (!first) return undefined;
      const row = this.storeData.rows.get(first.encodedPrimaryKey);
      return row ? structuredClone(row.value) : undefined;
    });
  }

  getAll(query?: unknown, count?: number): HarnessRequest<unknown[]> {
    this.tx.ensureActive();
    this.tx.recordIndexGetAll(`${this.storeData.name}.${this.name}`);
    return this.tx.scheduleRequest(() => {
      const entries = this.buildSortedEntries(query, 'next');
      const sliced = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
      const values: unknown[] = [];
      for (const entry of sliced) {
        const row = this.storeData.rows.get(entry.encodedPrimaryKey);
        if (row) values.push(structuredClone(row.value));
      }
      return values;
    });
  }

  getAllKeys(query?: unknown, count?: number): HarnessRequest<IdbValidKey[]> {
    this.tx.ensureActive();
    return this.tx.scheduleRequest(() => {
      const entries = this.buildSortedEntries(query, 'next');
      const sliced = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
      return sliced.map(e => structuredClone(e.primaryKey));
    });
  }

  count(query?: unknown): HarnessRequest<number> {
    this.tx.ensureActive();
    return this.tx.scheduleRequest(() => this.buildSortedEntries(query, 'next').length);
  }

  openCursor(query?: unknown, direction: IDBCursorDirection = 'next'): HarnessRequest<HarnessCursor | null> {
    this.tx.ensureActive();
    this.tx.recordCursorStep(this.storeData.name);
    const req = new HarnessRequest<HarnessCursor | null>(this.tx);
    this.tx.enqueueExistingRequest(req, () => {
      const entries = this.buildSortedEntries(query, direction);
      if (entries.length === 0) return null;
      return new HarnessCursor({
        tx: this.tx,
        storeData: this.storeData,
        req,
        entries,
        direction,
        includeValue: true,
      });
    });
    return req;
  }

  openKeyCursor(
    query?: unknown,
    direction: IDBCursorDirection = 'next',
  ): HarnessRequest<HarnessCursor | null> {
    this.tx.ensureActive();
    this.tx.recordCursorStep(this.storeData.name);
    const req = new HarnessRequest<HarnessCursor | null>(this.tx);
    this.tx.enqueueExistingRequest(req, () => {
      const entries = this.buildSortedEntries(query, direction);
      if (entries.length === 0) return null;
      return new HarnessCursor({
        tx: this.tx,
        storeData: this.storeData,
        req,
        entries,
        direction,
        includeValue: false,
      });
    });
    return req;
  }
}

class HarnessObjectStore {
  readonly name: string;
  readonly keyPath = null;
  readonly autoIncrement = false;
  readonly indexNames: HarnessDomStringList;
  private readonly tx: HarnessTransaction;
  private readonly storeData: StoredObjectStoreData;

  constructor(tx: HarnessTransaction, storeData: StoredObjectStoreData) {
    this.tx = tx;
    this.storeData = storeData;
    this.name = storeData.name;
    this.indexNames = new HarnessDomStringList(() => [...this.storeData.indexes.keys()].sort());
  }

  private sortedRows(query?: unknown, direction: IDBCursorDirection = 'next'): StoredRow[] {
    const matched: StoredRow[] = [];
    for (const row of this.storeData.rows.values()) {
      if (matchesQuery(row.key, query)) matched.push(row);
    }
    const reverse = direction === 'prev' || direction === 'prevunique';
    matched.sort((a, b) => {
      const cmp = compareIdbKeys(a.key, b.key);
      return reverse ? -cmp : cmp;
    });
    return matched;
  }

  createIndex(
    name: string,
    keyPath: string | readonly string[],
    options?: IDBIndexParameters,
  ): HarnessIndex {
    this.tx.ensureVersionChange();
    if (this.storeData.indexes.has(name)) {
      throw makeDomException(`Index '${name}' already exists`, 'ConstraintError');
    }
    const normalizedPath = Array.isArray(keyPath) ? [...keyPath] : String(keyPath);
    const spec: StoredIndexSpec = {
      name,
      keyPath: normalizedPath,
      unique: Boolean(options?.unique),
    };
    if (spec.unique) {
      const seen = new Set<string>();
      for (const row of this.storeData.rows.values()) {
        const idxKey = extractIndexKey(row.value, spec.keyPath);
        if (idxKey === undefined) continue;
        const enc = encodeCanonicalKey(idxKey);
        if (seen.has(enc)) {
          throw makeDomException('Duplicate unique index key during createIndex', 'ConstraintError');
        }
        seen.add(enc);
      }
    }
    this.storeData.indexes.set(name, spec);
    return new HarnessIndex(this.tx, this.storeData, spec);
  }

  deleteIndex(name: string): void {
    this.tx.ensureVersionChange();
    if (!this.storeData.indexes.has(name)) {
      throw makeDomException(`Index '${name}' not found`, 'NotFoundError');
    }
    this.storeData.indexes.delete(name);
  }

  index(name: string): HarnessIndex {
    this.tx.ensureNotFinished();
    const spec = this.storeData.indexes.get(name);
    if (!spec) {
      throw makeDomException(`Index '${name}' does not exist on '${this.name}'`, 'NotFoundError');
    }
    return new HarnessIndex(this.tx, this.storeData, spec);
  }

  get(query: unknown): HarnessRequest<unknown> {
    this.tx.ensureActive();
    if (query === undefined) throw makeDomException('Key required', 'DataError');
    this.tx.recordPointGet(this.name);
    return this.tx.scheduleRequest(() => {
      const rows = this.sortedRows(query, 'next');
      const first = rows[0];
      return first ? structuredClone(first.value) : undefined;
    });
  }

  getAll(query?: unknown, count?: number): HarnessRequest<unknown[]> {
    this.tx.ensureActive();
    this.tx.recordStoreGetAll(this.name, query === undefined || query === null);
    return this.tx.scheduleRequest(() => {
      const rows = this.sortedRows(query, 'next');
      const sliced = typeof count === 'number' && count >= 0 ? rows.slice(0, count) : rows;
      return sliced.map(r => structuredClone(r.value));
    });
  }

  getAllKeys(query?: unknown, count?: number): HarnessRequest<IdbValidKey[]> {
    this.tx.ensureActive();
    return this.tx.scheduleRequest(() => {
      const rows = this.sortedRows(query, 'next');
      const sliced = typeof count === 'number' && count >= 0 ? rows.slice(0, count) : rows;
      return sliced.map(r => structuredClone(r.key));
    });
  }

  count(query?: unknown): HarnessRequest<number> {
    this.tx.ensureActive();
    return this.tx.scheduleRequest(() => this.sortedRows(query, 'next').length);
  }

  put(value: unknown, rawKey?: unknown): HarnessRequest<IdbValidKey> {
    this.tx.ensureWritable();
    const key = normalizeIdbKey(rawKey);
    const encKey = encodeCanonicalKey(key);
    const clonedVal = structuredClone(value);
    return this.tx.scheduleRequest(() => {
      this.tx.checkInjectedPutFailure(this.name);
      this.tx.validateUniqueIndexesForWrite(this.storeData, encKey, clonedVal);
      this.storeData.rows.set(encKey, { key, value: structuredClone(clonedVal) });
      return structuredClone(key);
    });
  }

  add(value: unknown, rawKey?: unknown): HarnessRequest<IdbValidKey> {
    this.tx.ensureWritable();
    const key = normalizeIdbKey(rawKey);
    const encKey = encodeCanonicalKey(key);
    const clonedVal = structuredClone(value);
    return this.tx.scheduleRequest(() => {
      this.tx.checkInjectedPutFailure(this.name);
      if (this.storeData.rows.has(encKey)) {
        throw makeDomException(`Key already exists in '${this.name}'`, 'ConstraintError');
      }
      this.tx.validateUniqueIndexesForWrite(this.storeData, encKey, clonedVal);
      this.storeData.rows.set(encKey, { key, value: structuredClone(clonedVal) });
      return structuredClone(key);
    });
  }

  delete(query: unknown): HarnessRequest<undefined> {
    this.tx.ensureWritable();
    if (query === undefined) throw makeDomException('Key or range required', 'DataError');
    if (!(query instanceof HarnessKeyRange)) {
      normalizeIdbKey(query);
    }
    return this.tx.scheduleRequest(() => {
      for (const [enc, row] of [...this.storeData.rows.entries()]) {
        if (matchesQuery(row.key, query)) {
          this.storeData.rows.delete(enc);
        }
      }
      return undefined;
    });
  }

  clear(): HarnessRequest<undefined> {
    this.tx.ensureWritable();
    return this.tx.scheduleRequest(() => {
      this.storeData.rows.clear();
      return undefined;
    });
  }

  openCursor(query?: unknown, direction: IDBCursorDirection = 'next'): HarnessRequest<HarnessCursor | null> {
    this.tx.ensureActive();
    this.tx.recordCursorStep(this.name);
    const req = new HarnessRequest<HarnessCursor | null>(this.tx);
    this.tx.enqueueExistingRequest(req, () => {
      const rows = this.sortedRows(query, direction);
      if (rows.length === 0) return null;
      const entries: CursorEntry[] = rows.map(r => ({
        indexKey: r.key,
        primaryKey: r.key,
        encodedPrimaryKey: encodeCanonicalKey(r.key),
      }));
      return new HarnessCursor({
        tx: this.tx,
        storeData: this.storeData,
        req,
        entries,
        direction,
        includeValue: true,
      });
    });
    return req;
  }

  openKeyCursor(
    query?: unknown,
    direction: IDBCursorDirection = 'next',
  ): HarnessRequest<HarnessCursor | null> {
    this.tx.ensureActive();
    this.tx.recordCursorStep(this.name);
    const req = new HarnessRequest<HarnessCursor | null>(this.tx);
    this.tx.enqueueExistingRequest(req, () => {
      const rows = this.sortedRows(query, direction);
      if (rows.length === 0) return null;
      const entries: CursorEntry[] = rows.map(r => ({
        indexKey: r.key,
        primaryKey: r.key,
        encodedPrimaryKey: encodeCanonicalKey(r.key),
      }));
      return new HarnessCursor({
        tx: this.tx,
        storeData: this.storeData,
        req,
        entries,
        direction,
        includeValue: false,
      });
    });
    return req;
  }
}

class HarnessTransaction {
  readonly mode: IDBTransactionMode;
  readonly db: HarnessDatabase;
  readonly objectStoreNames: HarnessDomStringList;
  error: DOMException | null = null;
  oncomplete: ((ev: Event) => void) | null = null;
  onabort: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  private readonly allowedStores: Set<string>;
  private readonly workingStores: Map<string, StoredObjectStoreData>;
  private readonly onCommit: (working: Map<string, StoredObjectStoreData>) => void;
  private readonly onAborted: (err: DOMException) => void;
  private readonly telemetry: InternalTelemetry;
  private active = true;
  private aborted = false;
  private finished = false;
  private pendingOps = 0;
  private commitCheckScheduled = false;

  constructor(params: {
    db: HarnessDatabase;
    mode: IDBTransactionMode;
    scopeNames: readonly string[];
    workingStores: Map<string, StoredObjectStoreData>;
    telemetry: InternalTelemetry;
    onCommit: (working: Map<string, StoredObjectStoreData>) => void;
    onAborted: (err: DOMException) => void;
  }) {
    this.db = params.db;
    this.mode = params.mode;
    this.allowedStores = new Set(params.scopeNames);
    this.workingStores = params.workingStores;
    this.telemetry = params.telemetry;
    this.onCommit = params.onCommit;
    this.onAborted = params.onAborted;
    this.objectStoreNames = new HarnessDomStringList(() =>
      this.mode === 'versionchange'
        ? [...this.workingStores.keys()].sort()
        : [...this.allowedStores].sort(),
    );

    queueMicrotask(() => {
      this.active = false;
      this.scheduleAutoCommitIfIdle();
    });
  }

  setActiveForUpgradeCallback(fn: () => void): void {
    const prev = this.active;
    this.active = true;
    try {
      fn();
    } finally {
      this.active = prev;
      this.scheduleAutoCommitIfIdle();
    }
  }

  addStoreInVersionChange(name: string): HarnessObjectStore {
    this.ensureVersionChange();
    if (this.workingStores.has(name)) {
      throw makeDomException(`Object store '${name}' already exists`, 'ConstraintError');
    }
    const storeData: StoredObjectStoreData = {
      name,
      rows: new Map(),
      indexes: new Map(),
    };
    this.workingStores.set(name, storeData);
    this.allowedStores.add(name);
    return new HarnessObjectStore(this, storeData);
  }

  deleteStoreInVersionChange(name: string): void {
    this.ensureVersionChange();
    if (!this.workingStores.has(name)) {
      throw makeDomException(`Object store '${name}' does not exist`, 'NotFoundError');
    }
    this.workingStores.delete(name);
    this.allowedStores.delete(name);
  }

  getWorkingStoreNames(): readonly string[] {
    return [...this.workingStores.keys()].sort();
  }

  ensureNotFinished(): void {
    if (this.aborted || this.finished) {
      throw makeDomException('Transaction has finished', 'InvalidStateError');
    }
  }

  ensureActive(): void {
    this.ensureNotFinished();
    if (!this.active) {
      throw makeDomException(
        'Transaction is inactive (async gap outside IDB callback)',
        'TransactionInactiveError',
      );
    }
  }

  ensureWritable(): void {
    this.ensureActive();
    if (this.mode === 'readonly') {
      throw makeDomException('Cannot write in a readonly transaction', 'ReadOnlyError');
    }
  }

  ensureVersionChange(): void {
    this.ensureActive();
    if (this.mode !== 'versionchange') {
      throw makeDomException('Schema changes require a versionchange transaction', 'InvalidStateError');
    }
  }

  objectStore(name: string): HarnessObjectStore {
    this.ensureNotFinished();
    const permitted =
      this.mode === 'versionchange' ? this.workingStores.has(name) : this.allowedStores.has(name);
    const storeData = permitted ? this.workingStores.get(name) : undefined;
    if (!storeData) {
      throw makeDomException(`Object store '${name}' is not in transaction scope`, 'NotFoundError');
    }
    return new HarnessObjectStore(this, storeData);
  }

  validateUniqueIndexesForWrite(
    storeData: StoredObjectStoreData,
    writingEncodedPk: string,
    newValue: unknown,
  ): void {
    for (const spec of storeData.indexes.values()) {
      if (!spec.unique) continue;
      const newIdxKey = extractIndexKey(newValue, spec.keyPath);
      if (newIdxKey === undefined) continue;
      for (const [encPk, existingRow] of storeData.rows.entries()) {
        if (encPk === writingEncodedPk) continue;
        const exIdxKey = extractIndexKey(existingRow.value, spec.keyPath);
        if (exIdxKey !== undefined && compareIdbKeys(exIdxKey, newIdxKey) === 0) {
          throw makeDomException(
            `Unique index '${spec.name}' constraint violated`,
            'ConstraintError',
          );
        }
      }
    }
  }

  checkInjectedPutFailure(storeName: string): void {
    if (this.telemetry.failNextPutStores.has(storeName)) {
      this.telemetry.failNextPutStores.delete(storeName);
      throw makeDomException(`Injected write failure on store '${storeName}'`, 'UnknownError');
    }
  }

  recordStoreGetAll(storeName: string, unbound: boolean): void {
    this.telemetry.getAllCallsByStore.set(
      storeName,
      (this.telemetry.getAllCallsByStore.get(storeName) ?? 0) + 1,
    );
    if (unbound) {
      this.telemetry.unboundGetAllCallsByStore.set(
        storeName,
        (this.telemetry.unboundGetAllCallsByStore.get(storeName) ?? 0) + 1,
      );
    }
  }

  recordIndexGetAll(key: string): void {
    this.telemetry.indexGetAllCalls.set(
      key,
      (this.telemetry.indexGetAllCalls.get(key) ?? 0) + 1,
    );
  }

  recordPointGet(storeName: string): void {
    this.telemetry.pointGetCallsByStore.set(
      storeName,
      (this.telemetry.pointGetCallsByStore.get(storeName) ?? 0) + 1,
    );
  }

  recordCursorStep(storeName: string): void {
    this.telemetry.cursorStepsByStore.set(
      storeName,
      (this.telemetry.cursorStepsByStore.get(storeName) ?? 0) + 1,
    );
  }

  scheduleRequest<T>(compute: () => T): HarnessRequest<T> {
    const req = new HarnessRequest<T>(this);
    this.enqueueExistingRequest(req, compute);
    return req;
  }

  enqueueExistingRequest<T>(req: HarnessRequest<T>, compute: () => T): void {
    this.pendingOps += 1;
    req.readyState = 'pending';
    queueMicrotask(() => {
      if (this.aborted || this.finished) {
        this.pendingOps -= 1;
        return;
      }
      try {
        const value = compute();
        req.result = value;
        req.error = null;
        req.readyState = 'done';
        this.pendingOps -= 1;
        this.active = true;
        try {
          req.onsuccess?.(new Event('success'));
        } finally {
          this.active = false;
        }
        this.scheduleAutoCommitIfIdle();
      } catch (err) {
        const domErr =
          err instanceof DOMException
            ? err
            : makeDomException(err instanceof Error ? err.message : 'Request failed', 'UnknownError');
        req.error = domErr;
        req.readyState = 'done';
        this.pendingOps -= 1;
        this.active = true;
        try {
          req.onerror?.(new Event('error'));
          this.onerror?.(new Event('error'));
        } finally {
          this.active = false;
        }
        if (!this.aborted && !this.finished) {
          this.abortInternal(domErr);
        }
      }
    });
  }

  abort(): void {
    if (this.finished || this.aborted) {
      throw makeDomException('Transaction already finished', 'InvalidStateError');
    }
    this.abortInternal(makeDomException('Transaction was aborted', 'AbortError'));
  }

  private abortInternal(err: DOMException): void {
    if (this.aborted || this.finished) return;
    this.aborted = true;
    this.finished = true;
    this.active = false;
    this.error = err;
    queueMicrotask(() => {
      this.onabort?.(new Event('abort'));
      this.onAborted(err);
    });
  }

  private scheduleAutoCommitIfIdle(): void {
    if (this.aborted || this.finished || this.active || this.pendingOps > 0 || this.commitCheckScheduled) {
      return;
    }
    this.commitCheckScheduled = true;
    queueMicrotask(() => {
      this.commitCheckScheduled = false;
      if (this.aborted || this.finished || this.active || this.pendingOps > 0) return;
      this.finished = true;
      this.onCommit(this.workingStores);
      this.oncomplete?.(new Event('complete'));
    });
  }
}

class HarnessDatabase {
  readonly name: string;
  private currentVersion: number;
  private readonly dbRecord: StoredDatabaseData;
  private activeUpgradeTx: HarnessTransaction | null = null;
  private closed = false;
  readonly objectStoreNames: HarnessDomStringList;
  onversionchange: ((ev: IDBVersionChangeEvent) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  private readonly onClosedCallback: (conn: HarnessDatabase) => void;
  private readonly telemetry: InternalTelemetry;

  constructor(params: {
    dbRecord: StoredDatabaseData;
    initialVersion: number;
    telemetry: InternalTelemetry;
    onClosed: (conn: HarnessDatabase) => void;
  }) {
    this.dbRecord = params.dbRecord;
    this.name = params.dbRecord.name;
    this.currentVersion = params.initialVersion;
    this.telemetry = params.telemetry;
    this.onClosedCallback = params.onClosed;
    this.objectStoreNames = new HarnessDomStringList(() =>
      this.activeUpgradeTx
        ? this.activeUpgradeTx.getWorkingStoreNames()
        : [...this.dbRecord.stores.keys()].sort(),
    );
  }

  get version(): number {
    return this.currentVersion;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  attachUpgradeTx(tx: HarnessTransaction | null, newVersion?: number): void {
    this.activeUpgradeTx = tx;
    if (newVersion !== undefined) {
      this.currentVersion = newVersion;
    }
  }

  createObjectStore(name: string): HarnessObjectStore {
    if (!this.activeUpgradeTx) {
      throw makeDomException('createObjectStore outside versionchange', 'InvalidStateError');
    }
    return this.activeUpgradeTx.addStoreInVersionChange(name);
  }

  deleteObjectStore(name: string): void {
    if (!this.activeUpgradeTx) {
      throw makeDomException('deleteObjectStore outside versionchange', 'InvalidStateError');
    }
    this.activeUpgradeTx.deleteStoreInVersionChange(name);
  }

  transaction(
    storeNames: string | readonly string[],
    mode: IDBTransactionMode = 'readonly',
  ): HarnessTransaction {
    if (this.closed) {
      throw makeDomException('Database connection is closed', 'InvalidStateError');
    }
    if (this.activeUpgradeTx) {
      throw makeDomException('Upgrade transaction is still running', 'InvalidStateError');
    }
    if (mode !== 'readonly' && mode !== 'readwrite') {
      throw makeDomException('Invalid transaction mode', 'TypeError');
    }
    const list = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
    if (list.length === 0) {
      throw makeDomException('Transaction scope cannot be empty', 'InvalidAccessError');
    }
    for (const sName of list) {
      if (!this.dbRecord.stores.has(sName)) {
        throw makeDomException(`Object store '${sName}' not found`, 'NotFoundError');
      }
    }

    const working =
      mode === 'readwrite' ? cloneStoresMap(this.dbRecord.stores) : this.dbRecord.stores;

    return new HarnessTransaction({
      db: this,
      mode,
      scopeNames: list,
      workingStores: working,
      telemetry: this.telemetry,
      onCommit: committedWorking => {
        if (mode === 'readwrite') {
          for (const sName of list) {
            const updatedStore = committedWorking.get(sName);
            if (updatedStore) {
              this.dbRecord.stores.set(sName, updatedStore);
            }
          }
        }
      },
      onAborted: () => {
        /* working clone discarded automatically on abort */
      },
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosedCallback(this);
  }
}

interface InternalTelemetry {
  readonly getAllCallsByStore: Map<string, number>;
  readonly unboundGetAllCallsByStore: Map<string, number>;
  readonly indexGetAllCalls: Map<string, number>;
  readonly pointGetCallsByStore: Map<string, number>;
  readonly cursorStepsByStore: Map<string, number>;
  readonly failNextPutStores: Set<string>;
}

function makeVersionChangeEvent(
  type: string,
  oldVersion: number,
  newVersion: number | null,
): IDBVersionChangeEvent {
  const base = new Event(type);
  return Object.assign(base, { oldVersion, newVersion });
}

export function installIdbHarness(): IdbHarnessController {
  const databases = new Map<string, StoredDatabaseData>();
  const openConnections = new Map<string, Set<HarnessDatabase>>();

  const telemetry: InternalTelemetry = {
    getAllCallsByStore: new Map(),
    unboundGetAllCallsByStore: new Map(),
    indexGetAllCalls: new Map(),
    pointGetCallsByStore: new Map(),
    cursorStepsByStore: new Map(),
    failNextPutStores: new Set(),
  };

  const prevIndexedDB = Object.prototype.hasOwnProperty.call(globalThis, 'indexedDB')
    ? globalThis.indexedDB
    : undefined;
  const prevIDBKeyRange = Object.prototype.hasOwnProperty.call(globalThis, 'IDBKeyRange')
    ? globalThis.IDBKeyRange
    : undefined;

  const trackConnection = (name: string, conn: HarnessDatabase) => {
    let set = openConnections.get(name);
    if (!set) {
      set = new Set();
      openConnections.set(name, set);
    }
    set.add(conn);
  };

  const untrackConnection = (name: string, conn: HarnessDatabase) => {
    openConnections.get(name)?.delete(conn);
  };

  const factory = {
    cmp(a: unknown, b: unknown): number {
      return compareIdbKeys(normalizeIdbKey(a), normalizeIdbKey(b));
    },

    async databases(): Promise<IDBDatabaseInfo[]> {
      return [...databases.values()].map(d => ({ name: d.name, version: d.version }));
    },

    deleteDatabase(name: string): HarnessOpenRequest {
      const req = new HarnessOpenRequest(null);
      queueMicrotask(() => {
        const existing = databases.get(name);
        const oldVer = existing?.version ?? 0;
        const conns = [...(openConnections.get(name) ?? [])].filter(c => !c.isClosed);
        for (const c of conns) {
          c.onversionchange?.(makeVersionChangeEvent('versionchange', oldVer, null));
        }
        databases.delete(name);
        openConnections.delete(name);
        req.readyState = 'done';
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },

    open(name: string, requestedVersion?: number): HarnessOpenRequest {
      if (
        requestedVersion !== undefined &&
        (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1)
      ) {
        throw new TypeError('Invalid IndexedDB version');
      }
      const req = new HarnessOpenRequest(null);

      queueMicrotask(() => {
        const existing = databases.get(name);
        const oldVersion = existing?.version ?? 0;
        const targetVersion = requestedVersion ?? (existing ? existing.version : 1);

        if (existing && targetVersion < existing.version) {
          req.error = makeDomException(
            `Requested version (${targetVersion}) is less than existing version (${existing.version})`,
            'VersionError',
          );
          req.readyState = 'done';
          req.onerror?.(new Event('error'));
          return;
        }

        if (existing && targetVersion === existing.version) {
          const conn = new HarnessDatabase({
            dbRecord: existing,
            initialVersion: existing.version,
            telemetry,
            onClosed: c => untrackConnection(name, c),
          });
          trackConnection(name, conn);
          req.result = conn;
          req.readyState = 'done';
          req.onsuccess?.(new Event('success'));
          return;
        }

        // Version upgrade (`oldVersion < targetVersion`)
        const liveConns = [...(openConnections.get(name) ?? [])].filter(c => !c.isClosed);
        for (const c of liveConns) {
          c.onversionchange?.(makeVersionChangeEvent('versionchange', oldVersion, targetVersion));
        }
        const stillOpen = liveConns.filter(c => !c.isClosed);
        if (stillOpen.length > 0) {
          req.onblocked?.(makeVersionChangeEvent('blocked', oldVersion, targetVersion));
          return;
        }

        const draftRecord: StoredDatabaseData = {
          name,
          version: targetVersion,
          stores: existing ? cloneStoresMap(existing.stores) : new Map(),
        };
        const conn = new HarnessDatabase({
          dbRecord: existing ?? draftRecord,
          initialVersion: targetVersion,
          telemetry,
          onClosed: c => untrackConnection(name, c),
        });

        const upgradeTx = new HarnessTransaction({
          db: conn,
          mode: 'versionchange',
          scopeNames: [...draftRecord.stores.keys()],
          workingStores: draftRecord.stores,
          telemetry,
          onCommit: committedStores => {
            conn.attachUpgradeTx(null, targetVersion);
            if (existing) {
              existing.version = targetVersion;
              existing.stores = committedStores;
            } else {
              draftRecord.version = targetVersion;
              draftRecord.stores = committedStores;
              databases.set(name, draftRecord);
            }
            if (!conn.isClosed) {
              trackConnection(name, conn);
            }
            req.transaction = null;
            req.result = conn;
            req.readyState = 'done';
            queueMicrotask(() => {
              req.onsuccess?.(new Event('success'));
            });
          },
          onAborted: abortErr => {
            conn.attachUpgradeTx(null, oldVersion);
            conn.close();
            req.transaction = null;
            req.error = abortErr;
            req.readyState = 'done';
            queueMicrotask(() => {
              req.onerror?.(new Event('error'));
            });
          },
        });

        conn.attachUpgradeTx(upgradeTx, targetVersion);
        req.result = conn;
        req.transaction = upgradeTx;

        upgradeTx.setActiveForUpgradeCallback(() => {
          req.onupgradeneeded?.(
            makeVersionChangeEvent('upgradeneeded', oldVersion, targetVersion),
          );
        });
      });

      return req;
    },
  };

  Object.defineProperty(globalThis, 'indexedDB', {
    value: factory,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    value: HarnessKeyRange,
    configurable: true,
    writable: true,
  });

  const stats: IdbHarnessStats = {
    getAllCallsByStore: telemetry.getAllCallsByStore,
    unboundGetAllCallsByStore: telemetry.unboundGetAllCallsByStore,
    indexGetAllCalls: telemetry.indexGetAllCalls,
    pointGetCallsByStore: telemetry.pointGetCallsByStore,
    cursorStepsByStore: telemetry.cursorStepsByStore,
    reset() {
      telemetry.getAllCallsByStore.clear();
      telemetry.unboundGetAllCallsByStore.clear();
      telemetry.indexGetAllCalls.clear();
      telemetry.pointGetCallsByStore.clear();
      telemetry.cursorStepsByStore.clear();
    },
  };

  return {
    stats,
    injectFailNextPutOnStore(storeName: string) {
      telemetry.failNextPutStores.add(storeName);
    },
    inspectDatabaseVersion(name: string) {
      return databases.get(name)?.version;
    },
    inspectStoreNames(name: string) {
      const db = databases.get(name);
      return db ? [...db.stores.keys()].sort() : [];
    },
    inspectIndexNames(dbName: string, storeName: string) {
      const store = databases.get(dbName)?.stores.get(storeName);
      return store ? [...store.indexes.keys()].sort() : [];
    },
    inspectRawStoreValues(dbName: string, storeName: string) {
      const store = databases.get(dbName)?.stores.get(storeName);
      return store ? [...store.rows.values()].map(r => structuredClone(r.value)) : [];
    },
    uninstall() {
      if (prevIndexedDB === undefined) {
        Reflect.deleteProperty(globalThis, 'indexedDB');
      } else {
        Object.defineProperty(globalThis, 'indexedDB', {
          value: prevIndexedDB,
          configurable: true,
          writable: true,
        });
      }
      if (prevIDBKeyRange === undefined) {
        Reflect.deleteProperty(globalThis, 'IDBKeyRange');
      } else {
        Object.defineProperty(globalThis, 'IDBKeyRange', {
          value: prevIDBKeyRange,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}
