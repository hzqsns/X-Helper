import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const callbacks = new Map<string, () => void>();
  const occupied = new Set<string>();
  const invalid = new Set<string>();
  const callLog: string[] = [];

  const normalize = (accelerator: string) => accelerator.toLowerCase();
  const register = vi.fn<(accelerator: string, callback: () => void) => boolean>();
  const unregister = vi.fn<(accelerator: string) => void>();
  const unregisterAll = vi.fn<() => void>();
  const isRegistered = vi.fn<(accelerator: string) => boolean>();

  function reset(): void {
    callbacks.clear();
    occupied.clear();
    invalid.clear();
    callLog.length = 0;

    register.mockReset();
    register.mockImplementation((accelerator, callback) => {
      callLog.push(`register:${accelerator}`);
      const key = normalize(accelerator);
      if (invalid.has(key)) throw new TypeError(`Invalid accelerator: ${accelerator}`);
      if (occupied.has(key)) return false;
      callbacks.set(key, callback);
      return true;
    });

    unregister.mockReset();
    unregister.mockImplementation(accelerator => {
      callLog.push(`unregister:${accelerator}`);
      callbacks.delete(normalize(accelerator));
    });

    unregisterAll.mockReset();
    unregisterAll.mockImplementation(() => {
      callLog.push('unregisterAll');
      callbacks.clear();
    });

    isRegistered.mockReset();
    isRegistered.mockImplementation(accelerator => callbacks.has(normalize(accelerator)));
  }

  function trigger(accelerator: string): boolean {
    const cb = callbacks.get(normalize(accelerator));
    if (!cb) return false;
    cb();
    return true;
  }

  reset();

  return {
    callbacks,
    callLog,
    globalShortcut: { register, unregister, unregisterAll, isRegistered },
    markOccupied: (...keys: string[]) => keys.forEach(k => occupied.add(normalize(k))),
    markInvalid: (...keys: string[]) => keys.forEach(k => invalid.add(normalize(k))),
    trigger,
    reset,
  };
});

vi.mock('electron', () => ({ globalShortcut: harness.globalShortcut }));

import { createShortcuts } from '../../../core/shortcuts/binding';

type Shortcuts = ReturnType<typeof createShortcuts>;
type BindResult = ReturnType<Shortcuts['bind']>;

const occupiedMsg = (key: string, prev?: string) =>
  `快捷键 ${key} 已被其他应用占用，请更换或从顶部菜单栏唤起${prev ? `（已保留原可用快捷键 ${prev}）` : ''}`;
const invalidMsg = (key: string, prev?: string) =>
  `无效的快捷键格式：${key}${prev ? `（已保留原可用快捷键 ${prev}）` : ''}`;

function expectBindState(
  shortcuts: Shortcuts,
  result: BindResult,
  expected: { ok: boolean; active: string | null; registered: boolean; rolledBack: boolean; error?: string },
): void {
  expect(result).toEqual({
    ok: expected.ok,
    rolledBack: expected.rolledBack,
    activeShortcut: expected.active,
    ...(expected.error !== undefined ? { error: expected.error } : {}),
  });
  expect(shortcuts.active).toBe(expected.active);
  expect(shortcuts.registered).toBe(expected.registered);
  expect(shortcuts.error).toBe(expected.error ?? null);
}

function createSubject(initialAccelerator?: string): { summon: ReturnType<typeof vi.fn<() => void>>; shortcuts: Shortcuts } {
  const summon = vi.fn<() => void>();
  const shortcuts = createShortcuts(summon);
  if (initialAccelerator === undefined) {
    expect(shortcuts.active).toBeNull();
    expect(shortcuts.registered).toBe(false);
    expect(shortcuts.error).toBeNull();
  } else {
    expectBindState(shortcuts, shortcuts.bind(initialAccelerator), {
      ok: true,
      active: initialAccelerator,
      registered: true,
      rolledBack: false,
    });
    harness.callLog.length = 0;
  }
  return { summon, shortcuts };
}

describe('Desktop global shortcut binding & conflict fallback (AC-DT-WIN-01 / T-D1-02)', () => {
  beforeEach(() => {
    harness.reset();
    vi.stubEnv('XHELPER_TEST_MODE', undefined);
    vi.stubEnv('XHELPER_SIMULATE_OCCUPIED_SHORTCUT', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    {
      scenario: 'register returns false (system occupied)',
      input: 'Alt+Shift+Space',
      trimmed: 'Alt+Shift+Space',
      arrange: () => harness.markOccupied('Alt+Shift+Space'),
      expectedError: occupiedMsg('Alt+Shift+Space'),
      expectedCalls: ['register:Alt+Shift+Space'],
    },
    {
      scenario: 'register throws (invalid accelerator format)',
      input: '  Bad++Key  ',
      trimmed: 'Bad++Key',
      arrange: () => harness.markInvalid('Bad++Key'),
      expectedError: invalidMsg('Bad++Key'),
      expectedCalls: ['register:Bad++Key'],
    },
    {
      scenario: 'test-mode simulated occupied shortcut',
      input: 'Alt+Shift+Space',
      trimmed: 'Alt+Shift+Space',
      arrange: () => {
        vi.stubEnv('XHELPER_TEST_MODE', '1');
        vi.stubEnv('XHELPER_SIMULATE_OCCUPIED_SHORTCUT', ' Alt+Shift+Space , Control+Alt+Space ');
      },
      expectedError: occupiedMsg('Alt+Shift+Space'),
      expectedCalls: [],
    },
  ])('handles initial bind failure with no previous shortcut when $scenario', ({ input, trimmed, arrange, expectedError, expectedCalls }) => {
    const { summon, shortcuts } = createSubject();
    arrange();

    const res = shortcuts.bind(input);

    expectBindState(shortcuts, res, {
      ok: false,
      active: null,
      registered: false,
      rolledBack: false,
      error: expectedError,
    });
    expect(res.error).not.toContain('已保留原可用快捷键');
    expect(harness.callLog).toEqual(expectedCalls);
    expect(harness.globalShortcut.unregister).not.toHaveBeenCalled();
    expect(harness.globalShortcut.unregisterAll).not.toHaveBeenCalled();
    expect(harness.trigger(trimmed)).toBe(false);
    expect(summon).not.toHaveBeenCalled();
  });

  it.each([
    {
      scenario: 'register returns false',
      input: 'CommandOrControl+Shift+L',
      trimmed: 'CommandOrControl+Shift+L',
      arrange: () => harness.markOccupied('CommandOrControl+Shift+L'),
      expectedError: occupiedMsg('CommandOrControl+Shift+L', 'Alt+Shift+Space'),
      expectedCalls: ['register:CommandOrControl+Shift+L'],
    },
    {
      scenario: 'register throws',
      input: '  Invalid+Key+?  ',
      trimmed: 'Invalid+Key+?',
      arrange: () => harness.markInvalid('Invalid+Key+?'),
      expectedError: invalidMsg('Invalid+Key+?', 'Alt+Shift+Space'),
      expectedCalls: ['register:Invalid+Key+?'],
    },
    {
      scenario: 'test-mode simulated occupied shortcut',
      input: 'control+alt+space',
      trimmed: 'control+alt+space',
      arrange: () => {
        vi.stubEnv('XHELPER_TEST_MODE', '1');
        vi.stubEnv('XHELPER_SIMULATE_OCCUPIED_SHORTCUT', ' Alt+Shift+Space , Control+Alt+Space ');
      },
      expectedError: occupiedMsg('control+alt+space', 'Alt+Shift+Space'),
      expectedCalls: [],
    },
  ])('preserves summonable old callback and rollback state on rebind failure when $scenario', ({ input, trimmed, arrange, expectedError, expectedCalls }) => {
    const { summon, shortcuts } = createSubject('Alt+Shift+Space');
    expect(harness.trigger('Alt+Shift+Space')).toBe(true);
    expect(summon).toHaveBeenCalledTimes(1);

    arrange();
    const res = shortcuts.bind(input);

    expectBindState(shortcuts, res, {
      ok: false,
      active: 'Alt+Shift+Space',
      registered: true,
      rolledBack: true,
      error: expectedError,
    });
    expect(harness.callLog).toEqual(expectedCalls);
    expect(harness.globalShortcut.unregister).not.toHaveBeenCalled();
    expect(harness.globalShortcut.unregisterAll).not.toHaveBeenCalled();
    expect(harness.trigger(trimmed)).toBe(false);
    expect(harness.trigger('Alt+Shift+Space')).toBe(true);
    expect(summon).toHaveBeenCalledTimes(2);
  });

  it('recovers from simulated initial conflict via custom rebind and isolates test-mode env across cases', () => {
    // Prior it.each stubbed XHELPER_TEST_MODE='1'; beforeEach/afterEach must leave env clean by default
    expect(process.env.XHELPER_TEST_MODE).toBeUndefined();
    expect(process.env.XHELPER_SIMULATE_OCCUPIED_SHORTCUT).toBeUndefined();

    // Simulated occupation is ignored when XHELPER_TEST_MODE !== '1'
    vi.stubEnv('XHELPER_TEST_MODE', '0');
    vi.stubEnv('XHELPER_SIMULATE_OCCUPIED_SHORTCUT', 'Alt+Shift+Space');
    const gated = createSubject();
    expectBindState(gated.shortcuts, gated.shortcuts.bind('Alt+Shift+Space'), {
      ok: true,
      active: 'Alt+Shift+Space',
      registered: true,
      rolledBack: false,
    });

    // When XHELPER_TEST_MODE === '1', initial occupied failure recovers cleanly on custom rebind
    harness.reset();
    vi.stubEnv('XHELPER_TEST_MODE', '1');
    const { summon, shortcuts } = createSubject();
    expect(shortcuts.bind('Alt+Shift+Space').ok).toBe(false);
    expectBindState(shortcuts, shortcuts.bind('CommandOrControl+Shift+K'), {
      ok: true,
      active: 'CommandOrControl+Shift+K',
      registered: true,
      rolledBack: false,
    });
    expect(harness.trigger('CommandOrControl+Shift+K')).toBe(true);
    expect(summon).toHaveBeenCalledOnce();
  });

  it('short-circuits already-registered identical keys across casing/whitespace and re-registers only if OS lost registration', () => {
    const { summon, shortcuts } = createSubject('Alt+Shift+Space');

    for (const duplicate of ['Alt+Shift+Space', '  alt+shift+space  ']) {
      expectBindState(shortcuts, shortcuts.bind(duplicate), {
        ok: true,
        active: 'Alt+Shift+Space',
        registered: true,
        rolledBack: false,
      });
    }
    expect(harness.globalShortcut.isRegistered).toHaveBeenCalledTimes(2);
    expect(harness.callLog).toEqual([]);

    // Re-confirming the still-registered active key after a failed rebind clears shortcutError without re-registering
    harness.markOccupied('CommandOrControl+Shift+L');
    expect(shortcuts.bind('CommandOrControl+Shift+L').ok).toBe(false);
    expect(shortcuts.error).not.toBeNull();
    harness.callLog.length = 0;

    expectBindState(shortcuts, shortcuts.bind('Alt+Shift+Space'), {
      ok: true,
      active: 'Alt+Shift+Space',
      registered: true,
      rolledBack: false,
    });
    expect(harness.callLog).toEqual([]);

    // If OS registration was externally dropped, re-binding must register again without self-unregistering
    harness.callbacks.clear();
    expectBindState(shortcuts, shortcuts.bind('Alt+Shift+Space'), {
      ok: true,
      active: 'Alt+Shift+Space',
      registered: true,
      rolledBack: false,
    });
    expect(harness.callLog).toEqual(['register:Alt+Shift+Space']);
    expect(harness.globalShortcut.unregister).not.toHaveBeenCalled();
    expect(harness.trigger('Alt+Shift+Space')).toBe(true);
    expect(summon).toHaveBeenCalledOnce();
  });

  it('registers new shortcut strictly before unregistering old shortcut on successful rebind', () => {
    const { summon, shortcuts } = createSubject('Alt+Shift+Space');
    harness.markOccupied('CommandOrControl+Shift+L');
    expect(shortcuts.bind('CommandOrControl+Shift+L').ok).toBe(false);
    harness.callLog.length = 0;

    let wasOldStillRegisteredDuringNewRegister = false;
    const baseRegister = harness.globalShortcut.register.getMockImplementation();
    harness.globalShortcut.register.mockImplementationOnce((accelerator, callback) => {
      wasOldStillRegisteredDuringNewRegister =
        harness.callbacks.has('alt+shift+space') && harness.globalShortcut.unregister.mock.calls.length === 0;
      return baseRegister ? baseRegister(accelerator, callback) : false;
    });

    const res = shortcuts.bind('CommandOrControl+Shift+K');

    expect(wasOldStillRegisteredDuringNewRegister).toBe(true);
    expect(harness.callLog).toEqual([
      'register:CommandOrControl+Shift+K',
      'unregister:Alt+Shift+Space',
    ]);
    const newRegisterOrder = harness.globalShortcut.register.mock.invocationCallOrder.at(-1);
    const oldUnregisterOrder = harness.globalShortcut.unregister.mock.invocationCallOrder[0];
    expect(newRegisterOrder).toBeDefined();
    expect(oldUnregisterOrder).toBeDefined();
    expect(newRegisterOrder!).toBeLessThan(oldUnregisterOrder!);

    expectBindState(shortcuts, res, {
      ok: true,
      active: 'CommandOrControl+Shift+K',
      registered: true,
      rolledBack: false,
    });
    expect(harness.trigger('Alt+Shift+Space')).toBe(false);
    expect(summon).not.toHaveBeenCalled();
    expect(harness.trigger('CommandOrControl+Shift+K')).toBe(true);
    expect(summon).toHaveBeenCalledOnce();
  });

  it('unregisters all shortcuts on release() and clears rollback target for subsequent binds', () => {
    const { summon, shortcuts } = createSubject('Alt+Shift+Space');

    shortcuts.release();

    expect(harness.callLog).toEqual(['unregisterAll']);
    expect(harness.globalShortcut.unregisterAll).toHaveBeenCalledOnce();
    expect(shortcuts.active).toBeNull();
    expect(shortcuts.registered).toBe(false);
    expect(shortcuts.error).toBeNull();
    expect(harness.trigger('Alt+Shift+Space')).toBe(false);
    expect(summon).not.toHaveBeenCalled();

    harness.markOccupied('CommandOrControl+Shift+L');
    expectBindState(shortcuts, shortcuts.bind('CommandOrControl+Shift+L'), {
      ok: false,
      active: null,
      registered: false,
      rolledBack: false,
      error: occupiedMsg('CommandOrControl+Shift+L'),
    });

    expectBindState(shortcuts, shortcuts.bind('Alt+Shift+Space'), {
      ok: true,
      active: 'Alt+Shift+Space',
      registered: true,
      rolledBack: false,
    });
    expect(harness.trigger('Alt+Shift+Space')).toBe(true);
    expect(summon).toHaveBeenCalledOnce();
  });
});
