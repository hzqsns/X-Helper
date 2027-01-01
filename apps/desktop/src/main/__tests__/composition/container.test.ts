import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AuthorityLedgerRecord, RecallPartition, RecallReply, RecallRequest } from '@xh/contracts';
import type { DesktopBootstrapState } from '../../../ipc/registry';
import type { RecallGrantProposalDetailInput } from '../../business/pairing';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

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

    function isBootstrapSnapshot(value: unknown): value is DesktopBootstrapState {
      return Boolean(value && typeof value === 'object' && 'activeWorkbenchSection' in value);
    }

    function readBootstrapSnapshot(value: unknown): DesktopBootstrapState {
      if (!isBootstrapSnapshot(value)) {
        throw new Error('Expected DesktopBootstrapState');
      }
      return value;
    }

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
});
