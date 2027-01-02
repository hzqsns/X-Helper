import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AuthorityLedgerRecord,
  RecallContext,
  RecallHostState,
  RecallPartition,
  RecallReply,
  RecallRequest,
} from '@xh/contracts';
import type { DesktopBootstrapState } from '../../../ipc/registry';
import type { RecallGrantProposalDetailInput } from '../../business/pairing';
import type {
  CreateElectronRecallNotificationOptions,
  NativeNotificationConstructOptions,
  NativeNotificationInstancePort,
  SystemNotificationPermissionStatus,
} from '../../core/notifications/recall';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function isBootstrapSnapshot(value: unknown): value is DesktopBootstrapState {
  return Boolean(value && typeof value === 'object' && 'activeWorkbenchSection' in value);
}

function readBootstrapSnapshot(value: unknown): DesktopBootstrapState {
  if (!isBootstrapSnapshot(value)) {
    throw new Error('Expected DesktopBootstrapState');
  }
  return value;
}

describe('startDesktop production composition entry (F05 recall wiring)', () => {
  it('wires recall IPC, approveRecallGrant confirmation dialog, powerMonitor wakeup, and window-scoped recallNotice without triggering real OS notifications', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'xh-desk-container-'));
    tempDirs.push(userDataDir);

    const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const powerEvents = new EventEmitter();
    const appEvents = new EventEmitter();
    const showMessageBox = vi.fn().mockResolvedValue({ response: 1 });
    const nativeNotificationConstructed = vi.fn();

    interface FakeWindow {
      destroyed: boolean;
      visible: boolean;
      focused: boolean;
      role: string;
      events: EventEmitter;
      sentStates: unknown[];
      webContents: {
        id: number;
        mainFrame: { url: string };
        isLoadingMainFrame: () => boolean;
        getURL: () => string;
        on: (ev: string, fn: (...args: unknown[]) => void) => void;
        once: (ev: string, fn: (...args: unknown[]) => void) => void;
        removeListener: (ev: string, fn: (...args: unknown[]) => void) => void;
        setWindowOpenHandler: () => void;
        send: (channel: string, payload: unknown) => void;
      };
      isDestroyed: () => boolean;
      isVisible: () => boolean;
      isFocused: () => boolean;
      show: () => void;
      showInactive: () => void;
      hide: () => void;
      focus: () => void;
      blur: () => void;
      destroy: () => void;
      setAlwaysOnTop: () => void;
      setVisibleOnAllWorkspaces: () => void;
      getSize: () => [number, number];
      setPosition: () => void;
      on: (ev: string, fn: (...args: unknown[]) => void) => void;
      once: (ev: string, fn: (...args: unknown[]) => void) => void;
      removeListener: (ev: string, fn: (...args: unknown[]) => void) => void;
      loadFile: (filePath: string, opts?: { query?: Record<string, string> }) => Promise<void>;
    }

    let winSeq = 0;
    const createdWindows: FakeWindow[] = [];

    class FakeBrowserWindow {
      destroyed = false;
      visible = false;
      focused = false;
      role: string;
      events = new EventEmitter();
      sentStates: unknown[] = [];
      webContents: FakeWindow['webContents'];

      constructor(opts: { webPreferences?: { additionalArguments?: string[] } }) {
        const id = ++winSeq;
        const roleArg = opts.webPreferences?.additionalArguments?.find(a => a.startsWith('--xh-role='));
        this.role = roleArg ? roleArg.slice(10) : 'workbench';
        const frame = { url: '' };
        this.webContents = {
          id,
          mainFrame: frame,
          isLoadingMainFrame: () => false,
          getURL: () => frame.url,
          on: () => {},
          once: () => {},
          removeListener: () => {},
          setWindowOpenHandler: () => {},
          send: (_channel, payload) => {
            this.sentStates.push(payload);
          },
        };
        createdWindows.push(this);
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      isFocused() { return this.focused; }
      show() { this.visible = true; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; this.focused = false; }
      focus() { this.focused = true; this.events.emit('focus'); }
      blur() { this.focused = false; }
      destroy() { this.destroyed = true; this.visible = false; this.focused = false; this.events.emit('closed'); }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      getSize(): [number, number] { return [660, 470]; }
      setPosition() {}
      on(ev: string, fn: (...args: unknown[]) => void) { this.events.on(ev, fn); }
      once(ev: string, fn: (...args: unknown[]) => void) { this.events.once(ev, fn); }
      removeListener(ev: string, fn: (...args: unknown[]) => void) { this.events.removeListener(ev, fn); }
      async loadFile(filePath: string, opts?: { query?: Record<string, string> }) {
        const qs = opts?.query ? '?' + new URLSearchParams(opts.query).toString() : '';
        this.webContents.mainFrame.url = pathToFileURL(resolve(filePath)).href + qs;
      }
    }

    interface CapturedCoreOpts {
      approveRecallGrant?: (proposal: RecallGrantProposalDetailInput) => Promise<boolean>;
    }
    const capturedCoreOptions: CapturedCoreOpts[] = [];
    const recallCalls: Array<{ req: RecallRequest; permissionGranted?: boolean }> = [];
    let retiredHostOnStartup = false;
    const ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: 'acct_mori',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'active',
      dailyDigestEnabled: true,
      clearEpoch: 1,
      footprintMutationRev: 0,
      updatedAtMs: 1_798_700_000_000,
    };

    class FakeLocalCoreService {
      constructor(opts: CapturedCoreOpts) {
        capturedCoreOptions.push(opts);
      }
      isReady() { return true; }
      now() { return Date.parse('2026-12-31T08:30:00Z'); }
      async start() {}
      async stop() {}
      getPartitionRevision() { return 1; }
      async listPartitions() { return [ledger]; }
      async getAuthorityState(id: string) { return id === ledger.partitionId ? ledger : null; }
      async listPairings() { return []; }
      async listRecallPartitions(): Promise<RecallPartition[]> {
        return [
          {
            partitionId: ledger.partitionId,
            authorityEpoch: ledger.authorityEpoch,
            displayHandle: ledger.displayHandle,
            stableAccountId: ledger.stableAccountId,
            mode: 'SHARED_SQLITE',
            canManage: true,
            canImport: true,
            canNotify: true,
          },
        ];
      }
      async getRecallHost() {
        return {
          planPartitionId: retiredHostOnStartup ? null : 'part_01mori',
          planEpoch: retiredHostOnStartup ? 0 : 2,
          enabled: !retiredHostOnStartup,
        };
      }
      async recall(req: RecallRequest, ctx?: { permissionGranted?: boolean }): Promise<RecallReply> {
        recallCalls.push({ req, permissionGranted: ctx?.permissionGranted });
        if (req.op === 'tick' && ctx?.permissionGranted === false) {
          retiredHostOnStartup = true;
        }
        return {
          ok: true,
          partitionId: req.partitionId,
          authorityEpoch: req.authorityEpoch,
          querySeq: req.querySeq,
          recallRev: 1,
          localDate: '2026-12-31',
          enabled: true,
          timelineEnabled: true,
          passiveEnabled: true,
          ownerAccountId: 'acct_mori',
          seen: false,
          dismissed: false,
          muted: false,
          hasHistory: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [],
        };
      }
    }

    const prevEnv = {
      XHELPER_TEST_MODE: process.env.XHELPER_TEST_MODE,
      XHELPER_USER_DATA_DIR: process.env.XHELPER_USER_DATA_DIR,
      XHELPER_TEST_APPROVE_PAIRING: process.env.XHELPER_TEST_APPROVE_PAIRING,
    };
    process.env.XHELPER_TEST_MODE = '1';
    process.env.XHELPER_USER_DATA_DIR = userDataDir;
    delete process.env.XHELPER_TEST_APPROVE_PAIRING;

    let readyPromise: Promise<void> | null = null;

    vi.doMock('electron', () => ({
      app: {
        isPackaged: false,
        isReady: () => true,
        setPath: () => {},
        getPath: () => userDataDir,
        requestSingleInstanceLock: () => true,
        setAppUserModelId: () => {},
        dock: { hide: () => {} },
        hide: () => {},
        quit: () => {},
        on: (ev: string, fn: (...args: unknown[]) => void) => appEvents.on(ev, fn),
        removeListener: (ev: string, fn: (...args: unknown[]) => void) =>
          appEvents.removeListener(ev, fn),
        whenReady: () => ({
          then: (fn: () => Promise<void>) => {
            readyPromise = fn();
            return readyPromise;
          },
        }),
      },
      BrowserWindow: FakeBrowserWindow,
      Menu: { buildFromTemplate: (t: unknown) => t },
      Tray: class {
        setToolTip() {}
        setContextMenu() {}
      },
      Notification: class {
        static isSupported() { return true; }
        constructor() { nativeNotificationConstructed(); }
      },
      dialog: { showMessageBox },
      globalShortcut: {
        register: () => true,
        isRegistered: () => true,
        unregister: () => {},
        unregisterAll: () => {},
      },
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, fn);
        },
      },
      nativeImage: {
        createFromDataURL: () => ({ setTemplateImage: () => {} }),
      },
      powerMonitor: {
        on: (ev: string, fn: (...args: unknown[]) => void) => powerEvents.on(ev, fn),
        removeListener: (ev: string, fn: (...args: unknown[]) => void) =>
          powerEvents.removeListener(ev, fn),
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      },
      session: {
        fromPartition: () => ({
          clearStorageData: async () => {},
          clearCache: async () => {},
        }),
      },
      clipboard: { writeText: () => {} },
      shell: { openExternal: async () => {} },
    }));

    vi.doMock('@xh/data-service', () => ({
      LocalCoreService: FakeLocalCoreService,
    }));

    try {
      const { startDesktop } = await import('../../composition/container');
      startDesktop();
      await readyPromise;

      // 1. approveRecallGrant dialog is wired and fail-closed when dialog is cancelled vs confirmed
      const [coreOpts] = capturedCoreOptions;
      if (!coreOpts || typeof coreOpts.approveRecallGrant !== 'function') {
        throw new Error('Expected approveRecallGrant option to be wired');
      }
      const approveRecallGrant = coreOpts.approveRecallGrant;

      showMessageBox.mockResolvedValueOnce({ response: 0 });
      const denied = await approveRecallGrant({
        pairingId: 'pair_1',
        profileLabel: 'Chrome Profile 1',
        partitionId: 'part_01mori',
        displayHandle: 'mori',
        stableAccountId: 'acct_mori',
        capabilities: ['read_search', 'manage_settings'],
        currentAuthRev: 1,
      });
      expect(denied).toBe(false);

      showMessageBox.mockResolvedValueOnce({ response: 1 });
      const approved = await approveRecallGrant({
        pairingId: 'pair_1',
        profileLabel: 'Chrome Profile 1',
        partitionId: 'part_01mori',
        displayHandle: 'mori',
        stableAccountId: 'acct_mori',
        capabilities: ['read_search', 'manage_settings'],
        currentAuthRev: 1,
        isReissue: true,
      });
      expect(approved).toBe(true);

      const wbWin = createdWindows.find(w => w.role === 'workbench')!;
      const palWin = createdWindows.find(w => w.role === 'palette')!;
      expect(wbWin).toBeDefined();
      expect(palWin).toBeDefined();

      // 2. Palette can jump to recall section via xh:openWorkbenchSection('recall'), but CANNOT invoke xh:runRecall
      const openSection = ipcHandlers.get('xh:openWorkbenchSection')!;
      const runRecall = ipcHandlers.get('xh:runRecall')!;
      const listRecallPartitions = ipcHandlers.get('xh:listRecallPartitions')!;
      const getBootstrapState = ipcHandlers.get('xh:getBootstrapState')!;

      openSection(
        { sender: palWin.webContents, senderFrame: palWin.webContents.mainFrame },
        'recall',
      );
      const wbBootstrap = readBootstrapSnapshot(
        await getBootstrapState({
          sender: wbWin.webContents,
          senderFrame: wbWin.webContents.mainFrame,
        }),
      );
      expect(wbBootstrap.activeWorkbenchSection).toBe('recall');

      expect(() =>
        runRecall(
          { sender: palWin.webContents, senderFrame: palWin.webContents.mainFrame },
          { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 1, op: 'summary' },
        ),
      ).toThrow('FORBIDDEN_IPC_SENDER');

      // 3. Workbench invokes xh:listRecallPartitions and xh:runRecall cleanly
      const parts = await listRecallPartitions({
        sender: wbWin.webContents,
        senderFrame: wbWin.webContents.mainFrame,
      });
      expect(Array.isArray(parts) && parts.length === 1).toBe(true);

      const reply = await runRecall(
        { sender: wbWin.webContents, senderFrame: wbWin.webContents.mainFrame },
        { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 1, op: 'summary' },
      );
      expect(Boolean(reply && typeof reply === 'object' && 'ok' in reply && reply.ok === true)).toBe(
        true,
      );
      expect(recallCalls.some(c => c.req.op === 'summary')).toBe(true);
      expect(retiredHostOnStartup).toBe(true);
      expect(recallCalls.some(c => c.req.op === 'tick' && c.permissionGranted === false)).toBe(
        true,
      );

      // 4. powerMonitor 'resume' bumps recallInvalidationSeq
      const seqBeforeResume = wbBootstrap.recallInvalidationSeq ?? 0;
      powerEvents.emit('resume');
      await vi.waitFor(async () => {
        const nextState = readBootstrapSnapshot(
          await getBootstrapState({
            sender: wbWin.webContents,
            senderFrame: wbWin.webContents.mainFrame,
          }),
        );
        expect(nextState.recallInvalidationSeq ?? 0).toBeGreaterThan(seqBeforeResume);
      });

      // 5. Real OS Notification class was NEVER instantiated in test mode
      expect(nativeNotificationConstructed).not.toHaveBeenCalled();
    } finally {
      if (prevEnv.XHELPER_TEST_MODE === undefined) delete process.env.XHELPER_TEST_MODE;
      else process.env.XHELPER_TEST_MODE = prevEnv.XHELPER_TEST_MODE;
      if (prevEnv.XHELPER_USER_DATA_DIR === undefined) delete process.env.XHELPER_USER_DATA_DIR;
      else process.env.XHELPER_USER_DATA_DIR = prevEnv.XHELPER_USER_DATA_DIR;
      if (prevEnv.XHELPER_TEST_APPROVE_PAIRING === undefined) delete process.env.XHELPER_TEST_APPROVE_PAIRING;
      else process.env.XHELPER_TEST_APPROVE_PAIRING = prevEnv.XHELPER_TEST_APPROVE_PAIRING;
      vi.doUnmock('electron');
      vi.doUnmock('@xh/data-service');
    }
  });

  it('handles macOS closed-window background delivery, same-host repeated clicks, wakeup history re-attach, focus revocation, and cold-launch token fail-closed', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'xh-desk-mac-notify-'));
    tempDirs.push(userDataDir);

    const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const powerEvents = new EventEmitter();
    const appEvents = new EventEmitter();
    const appFocusCalls: Array<{ steal?: boolean } | undefined> = [];

    class FakeMacNotification extends EventEmitter implements NativeNotificationInstancePort {
      readonly id?: string;
      readonly title: string;
      readonly body: string;
      closed = false;

      constructor(options: NativeNotificationConstructOptions) {
        super();
        this.id = options.id;
        this.title = options.title;
        this.body = options.body;
        createdNotifications.push(this);
      }

      show(): void {
        this.emit('show');
      }

      close(): void {
        this.closed = true;
        this.emit('close');
      }
    }

    const createdNotifications: FakeMacNotification[] = [];
    const removedNotificationIds: Array<string | string[]> = [];
    let historyItems: NativeNotificationInstancePort[] = [];
    let getHistoryCallCount = 0;

    class FakeMacNotificationClass extends FakeMacNotification {
      static isSupported(): boolean {
        return true;
      }
      static remove(id: string | string[]): void {
        removedNotificationIds.push(id);
      }
      static async getHistory(): Promise<readonly NativeNotificationInstancePort[]> {
        getHistoryCallCount += 1;
        return historyItems;
      }
    }

    let winSeq = 0;
    class FakeBrowserWindow {
      destroyed = false;
      visible = false;
      focused = false;
      role: string;
      events = new EventEmitter();
      webContents: {
        id: number;
        mainFrame: { url: string };
        isLoadingMainFrame: () => boolean;
        getURL: () => string;
        on: () => void;
        once: () => void;
        removeListener: () => void;
        setWindowOpenHandler: () => void;
        send: () => void;
      };

      constructor(opts: { webPreferences?: { additionalArguments?: string[] } }) {
        const id = ++winSeq;
        const roleArg = opts.webPreferences?.additionalArguments?.find(a =>
          a.startsWith('--xh-role='),
        );
        this.role = roleArg ? roleArg.slice(10) : 'workbench';
        const frame = { url: '' };
        this.webContents = {
          id,
          mainFrame: frame,
          isLoadingMainFrame: () => false,
          getURL: () => frame.url,
          on: () => {},
          once: () => {},
          removeListener: () => {},
          setWindowOpenHandler: () => {},
          send: () => {},
        };
        createdWindows.push(this);
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      isFocused() { return this.focused; }
      show() { this.visible = true; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; this.focused = false; }
      focus() { this.focused = true; this.events.emit('focus'); }
      blur() { this.focused = false; }
      destroy() {
        this.destroyed = true;
        this.visible = false;
        this.focused = false;
        this.events.emit('closed');
      }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      getSize(): [number, number] { return [660, 470]; }
      setPosition() {}
      on(ev: string, fn: (...args: unknown[]) => void) { this.events.on(ev, fn); }
      once(ev: string, fn: (...args: unknown[]) => void) { this.events.once(ev, fn); }
      removeListener(ev: string, fn: (...args: unknown[]) => void) {
        this.events.removeListener(ev, fn);
      }
      async loadFile(filePath: string, opts?: { query?: Record<string, string> }) {
        const qs = opts?.query ? '?' + new URLSearchParams(opts.query).toString() : '';
        this.webContents.mainFrame.url = pathToFileURL(resolve(filePath)).href + qs;
      }
    }

    const createdWindows: FakeBrowserWindow[] = [];

    const ledgerMori: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: 'acct_mori',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'active',
      dailyDigestEnabled: true,
      clearEpoch: 1,
      footprintMutationRev: 0,
      updatedAtMs: 1_798_700_000_000,
    };
    const ledgerAlice: AuthorityLedgerRecord = {
      ...ledgerMori,
      partitionId: 'part_02alice',
      displayHandle: 'alice',
      displayName: 'Alice',
      stableAccountId: 'acct_alice',
    };

    let currentClockMs = Date.parse('2026-12-31T01:00:00Z');
    let hostState: RecallHostState = {
      planPartitionId: null,
      planEpoch: 0,
      enabled: false,
      planVersion: 1,
    };

    class FakeLocalCoreService {
      isReady() { return true; }
      now() { return currentClockMs; }
      async start() {}
      async stop() {}
      getPartitionRevision() { return 1; }
      async listPartitions() { return [ledgerMori, ledgerAlice]; }
      async getAuthorityState(id: string) {
        if (id === ledgerMori.partitionId) return ledgerMori;
        if (id === ledgerAlice.partitionId) return ledgerAlice;
        return null;
      }
      async listPairings() { return []; }
      async listRecallPartitions(): Promise<RecallPartition[]> {
        return [ledgerMori, ledgerAlice].map(l => ({
          partitionId: l.partitionId,
          authorityEpoch: l.authorityEpoch,
          displayHandle: l.displayHandle,
          stableAccountId: l.stableAccountId,
          mode: 'SHARED_SQLITE',
          canManage: true,
          canImport: true,
          canNotify: true,
        }));
      }
      async getRecallHost(): Promise<RecallHostState> {
        return hostState;
      }
      async recall(req: RecallRequest, ctx: RecallContext): Promise<RecallReply> {
        const okBase = {
          ok: true as const,
          partitionId: req.partitionId,
          authorityEpoch: req.authorityEpoch,
          querySeq: req.querySeq,
          recallRev: 1,
          localDate: '2026-12-31',
          enabled: true,
          timelineEnabled: true,
          passiveEnabled: true,
          ownerAccountId: 'acct_mori',
          seen: false,
          dismissed: false,
          muted: false,
          hasHistory: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [],
        };

        if (req.op === 'schedule' && req.enabled === true) {
          hostState = {
            planPartitionId: req.partitionId,
            planEpoch: req.authorityEpoch,
            enabled: true,
            planVersion: 2,
            time: req.time ?? '09:00',
            nextAtMs: currentClockMs + 30,
          };
          return {
            ...okBase,
            plan: {
              enabled: true,
              time: '09:00',
              version: 2,
              otherPartition: false,
              clockError: false,
              nextAtMs: hostState.nextAtMs ?? undefined,
            },
          };
        }

        if (req.op === 'tick') {
          if (!ctx.permissionGranted) {
            const withdrawToken = hostState.clickToken?.token;
            hostState = {
              planPartitionId: null,
              planEpoch: 0,
              enabled: false,
              planVersion: (hostState.planVersion ?? 1) + 1,
              clickToken: null,
              delivery: null,
            };
            return {
              ...okBase,
              ...(withdrawToken ? { withdrawToken } : {}),
            };
          }
          if (
            hostState.enabled &&
            hostState.occupiedDay !== '2026-12-31' &&
            hostState.nextAtMs != null &&
            currentClockMs >= hostState.nextAtMs &&
            typeof ctx.token === 'string'
          ) {
            hostState = {
              ...hostState,
              occupiedDay: '2026-12-31',
              nextAtMs: currentClockMs + 86_400_000,
              delivery: {
                token: ctx.token,
                partitionId: req.partitionId,
                authorityEpoch: req.authorityEpoch,
                localDate: '2026-12-31',
                planVersion: hostState.planVersion ?? 2,
                authRev: 0,
                state: 'delivering',
                occupiedAtMs: currentClockMs,
                settledAtMs: null,
              },
              clickToken: {
                token: ctx.token,
                partitionId: req.partitionId,
                authorityEpoch: req.authorityEpoch,
                localDate: '2026-12-31',
                planVersion: hostState.planVersion ?? 2,
                authRev: 0,
              },
            };
            return { ...okBase, notifyToken: ctx.token };
          }
          return okBase;
        }

        if (req.op === 'verify') {
          return { ...okBase, ...(req.token ? { notifyToken: req.token } : {}) };
        }

        if (req.op === 'settle') {
          if (req.outcome === 'accepted' && hostState.delivery) {
            hostState = {
              ...hostState,
              delivery: {
                ...hostState.delivery,
                state: 'accepted',
                settledAtMs: currentClockMs,
              },
            };
          }
          return okBase;
        }

        if (req.op === 'update' && req.action === 'seen') {
          const withdrawToken = hostState.clickToken?.token;
          hostState = {
            ...hostState,
            clickToken: null,
          };
          return {
            ...okBase,
            seen: true,
            ...(withdrawToken ? { withdrawToken } : {}),
          };
        }

        if (req.op === 'click') {
          if (!ctx.permissionGranted || !hostState.clickToken || hostState.clickToken.token !== req.token) {
            return { ok: false, code: 'STALE_CONTEXT', error: '这条提醒已过期' };
          }
          return okBase;
        }

        return okBase;
      }
    }

    let currentOsPermission: SystemNotificationPermissionStatus = 'unknown';
    const capturedProductionAdapterOptions: CreateElectronRecallNotificationOptions[] = [];

    const prevEnv = {
      XHELPER_TEST_MODE: process.env.XHELPER_TEST_MODE,
      XHELPER_PREWARM_PALETTE_ON_START: process.env.XHELPER_PREWARM_PALETTE_ON_START,
    };
    delete process.env.XHELPER_TEST_MODE;
    process.env.XHELPER_PREWARM_PALETTE_ON_START = '0';

    let readyPromise: Promise<void> | null = null;

    vi.doMock('electron', () => ({
      app: {
        isPackaged: false,
        isReady: () => true,
        setPath: () => {},
        getPath: () => userDataDir,
        requestSingleInstanceLock: () => true,
        setAppUserModelId: () => {},
        dock: { hide: () => {} },
        focus: (opts?: { steal?: boolean }) => {
          appFocusCalls.push(opts);
        },
        hide: () => {},
        quit: () => {},
        on: (ev: string, fn: (...args: unknown[]) => void) => appEvents.on(ev, fn),
        removeListener: (ev: string, fn: (...args: unknown[]) => void) =>
          appEvents.removeListener(ev, fn),
        whenReady: () => ({
          then: (fn: () => Promise<void>) => {
            readyPromise = fn();
            return readyPromise;
          },
        }),
      },
      BrowserWindow: FakeBrowserWindow,
      Menu: { buildFromTemplate: (t: unknown) => t },
      Tray: class {
        setToolTip() {}
        setContextMenu() {}
      },
      Notification: FakeMacNotificationClass,
      dialog: { showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) },
      globalShortcut: {
        register: () => true,
        isRegistered: () => true,
        unregister: () => {},
        unregisterAll: () => {},
      },
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, fn);
        },
      },
      nativeImage: {
        createFromDataURL: () => ({ setTemplateImage: () => {} }),
      },
      powerMonitor: {
        on: (ev: string, fn: (...args: unknown[]) => void) => powerEvents.on(ev, fn),
        removeListener: (ev: string, fn: (...args: unknown[]) => void) =>
          powerEvents.removeListener(ev, fn),
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      },
      session: {
        fromPartition: () => ({
          clearStorageData: async () => {},
          clearCache: async () => {},
        }),
      },
      clipboard: { writeText: () => {} },
      shell: { openExternal: async () => {} },
    }));

    // Import the real adapter only after its Electron dependency has been mocked.
    const actualNotificationsModule = await vi.importActual<
      typeof import('../../core/notifications/recall')
    >('../../core/notifications/recall');

    vi.doMock('../../core/notifications/recall', () => ({
      ...actualNotificationsModule,
      createElectronRecallNotificationAdapter: (
        opts: CreateElectronRecallNotificationOptions,
      ) => {
        capturedProductionAdapterOptions.push(opts);
        return actualNotificationsModule.createElectronRecallNotificationAdapter({
          ...opts,
          platform: 'darwin',
          isPackaged: true,
          isTestMode: false,
          formalDeliveryEnabled: true,
          execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
          NotificationClass: FakeMacNotificationClass,
          verifyMacCodeSignature: async () => true,
          systemPermission: {
            queryPermission: async () => currentOsPermission,
            requestPermission: async () => currentOsPermission,
          },
        });
      },
    }));

    vi.doMock('@xh/data-service', () => ({
      LocalCoreService: FakeLocalCoreService,
    }));

    try {
      const { startDesktop } = await import('../../composition/container');
      // The container captures isMac synchronously, independently of the mocked adapter.
      // Exercise the macOS ready event on Linux CI without changing the rest of the test process.
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        startDesktop();
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
      // Cold-launch notification token that has no active mapping expires fail-closed on startup
      appEvents.emit('ready', {}, {
        identifier: 'stale_cold_launch_token_1',
        actionIdentifier: 'com.apple.UNNotificationDefaultActionIdentifier',
      });
      await readyPromise;

      // Verify production container keeps release gate closed by default (no formalDeliveryEnabled override!)
      expect(capturedProductionAdapterOptions).toHaveLength(1);
      expect(capturedProductionAdapterOptions[0]?.formalDeliveryEnabled).toBeUndefined();
      expect(capturedProductionAdapterOptions[0]?.systemPermission).toBeUndefined();

      const getBootstrapState = ipcHandlers.get('xh:getBootstrapState')!;
      const requestPerm = ipcHandlers.get('xh:requestRecallNotificationPermission')!;
      const runRecall = ipcHandlers.get('xh:runRecall')!;
      const selectPartition = ipcHandlers.get('xh:selectPartition')!;
      const clearNotice = ipcHandlers.get('xh:clearRecallNotice')!;

      const initialWb = createdWindows.find(w => w.role === 'workbench' && !w.isDestroyed())!;
      expect(initialWb).toBeDefined();

      // Cold-launch stale token produced expired notice and withdrew token without leaking post content
      await vi.waitFor(async () => {
        const snap = readBootstrapSnapshot(
          await getBootstrapState({
            sender: initialWb.webContents,
            senderFrame: initialWb.webContents.mainFrame,
          }),
        );
        expect(snap.recallNotice).toBe('这条提醒已过期');
      });
      await clearNotice({
        sender: initialWb.webContents,
        senderFrame: initialWb.webContents.mainFrame,
      });

      // 1. Unknown permission state strictly refuses authorization & delivery
      expect(
        await requestPerm({
          sender: initialWb.webContents,
          senderFrame: initialWb.webContents.mainFrame,
        }),
      ).toBe(false);
      expect(createdNotifications).toHaveLength(0);

      // 2. Grant OS permission, opt in, select cached partition, schedule due reminder, then CLOSE Workbench window
      currentOsPermission = 'granted';
      expect(
        await requestPerm({
          sender: initialWb.webContents,
          senderFrame: initialWb.webContents.mainFrame,
        }),
      ).toBe(true);

      await selectPartition(
        {
          sender: initialWb.webContents,
          senderFrame: initialWb.webContents.mainFrame,
        },
        'part_01mori',
      );

      await runRecall(
        {
          sender: initialWb.webContents,
          senderFrame: initialWb.webContents.mainFrame,
        },
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 1,
          op: 'schedule',
          enabled: true,
          time: '09:00',
          planVersion: 1,
        },
      );

      // Close Workbench window (⌘W / red close button): renderer destroyed, menu-bar process stays alive
      initialWb.events.emit('close', { preventDefault: () => {} });
      expect(initialWb.isDestroyed()).toBe(true);
      expect(createdWindows.some(w => !w.isDestroyed())).toBe(false);

      // Advance clock & wait for background scheduled timer to deliver while ALL windows are closed
      currentClockMs += 1_000;
      await vi.waitFor(() => {
        expect(createdNotifications).toHaveLength(1);
      });
      const deliveredNote = createdNotifications[0]!;
      expect(deliveredNote.title).toBe('那年今日');
      expect(deliveredNote.body).toBe('往年的今天，你留下过记录。点开看看吧。');
      expect(typeof deliveredNote.id).toBe('string');

      // 3. Click notification while all windows are closed -> recreates Workbench, focuses app, clears multi-partition cached selection
      const focusCountBeforeClick = appFocusCalls.length;
      deliveredNote.emit('click');

      await vi.waitFor(() => {
        const reopened = createdWindows.find(w => w.role === 'workbench' && !w.isDestroyed());
        expect(reopened).toBeDefined();
      });
      const reopenedWb = createdWindows.find(w => w.role === 'workbench' && !w.isDestroyed())!;
      expect(appFocusCalls.length).toBeGreaterThan(focusCountBeforeClick);

      let navSeqAfterFirstClick = 0;
      await vi.waitFor(async () => {
        const snap = readBootstrapSnapshot(
          await getBootstrapState({
            sender: reopenedWb.webContents,
            senderFrame: reopenedWb.webContents.mainFrame,
          }),
        );
        expect(snap.selectedPartitionId).toBeNull();
        expect(snap.activeWorkbenchSection).toBe('recall');
        expect(snap.recallNotice).toBeNull();
        navSeqAfterFirstClick = snap.navigationSeq;
      });

      // 4. Sleep/wakeup re-attaches history without duplicate listeners; same-host 2nd click fires 1:1 (navigationSeq + 1)
      historyItems = [deliveredNote];
      const historyCallsBeforeWake = getHistoryCallCount;
      powerEvents.emit('unlock-screen');
      await vi.waitFor(() => {
        expect(getHistoryCallCount).toBeGreaterThan(historyCallsBeforeWake);
      });

      deliveredNote.emit('click');
      await vi.waitFor(async () => {
        const snap = readBootstrapSnapshot(
          await getBootstrapState({
            sender: reopenedWb.webContents,
            senderFrame: reopenedWb.webContents.mainFrame,
          }),
        );
        expect(snap.activeWorkbenchSection).toBe('recall');
        expect(snap.navigationSeq).toBe(navSeqAfterFirstClick + 1);
      });

      // After user marks 'seen', token is withdrawn; clicking a lingering OS banner reports expired & removes it
      await runRecall(
        {
          sender: reopenedWb.webContents,
          senderFrame: reopenedWb.webContents.mainFrame,
        },
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 2,
          op: 'update',
          action: 'seen',
          localDate: '2026-12-31',
          expectedRev: 1,
          mutationId: 'mut_seen_01',
        },
      );
      expect(removedNotificationIds).toContain(deliveredNote.id!);

      // 5. Revoking OS permission in System Settings and focusing Workbench immediately retires the active host plan
      expect(hostState.enabled).toBe(true);
      currentOsPermission = 'denied';
      reopenedWb.focus();
      await vi.waitFor(() => {
        expect(hostState.enabled).toBe(false);
        expect(hostState.planPartitionId).toBeNull();
      });
    } finally {
      if (prevEnv.XHELPER_TEST_MODE === undefined) delete process.env.XHELPER_TEST_MODE;
      else process.env.XHELPER_TEST_MODE = prevEnv.XHELPER_TEST_MODE;
      if (prevEnv.XHELPER_PREWARM_PALETTE_ON_START === undefined) {
        delete process.env.XHELPER_PREWARM_PALETTE_ON_START;
      } else {
        process.env.XHELPER_PREWARM_PALETTE_ON_START = prevEnv.XHELPER_PREWARM_PALETTE_ON_START;
      }
      vi.doUnmock('../../core/notifications/recall');
      vi.doUnmock('electron');
      vi.doUnmock('@xh/data-service');
    }
  });
});
