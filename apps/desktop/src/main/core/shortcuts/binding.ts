import { globalShortcut } from 'electron';
import { isSimulatedOccupiedShortcut } from './occupied';

export function createShortcuts(summon: () => void) {
  let activeRegisteredShortcut: string | null = null;
  let shortcutRegistered = false;
  let shortcutError: string | null = null;
  function tryBindGlobalShortcut(nextAccelerator: string): {
    ok: boolean;
    error?: string;
    rolledBack: boolean;
    activeShortcut: string | null;
  } {
    const trimmed = nextAccelerator.trim();
    const prevActive = activeRegisteredShortcut;

    if (
      prevActive &&
      prevActive.toLowerCase() === trimmed.toLowerCase() &&
      !isSimulatedOccupiedShortcut(trimmed) &&
      globalShortcut.isRegistered(prevActive)
    ) {
      shortcutRegistered = true;
      shortcutError = null;
      return { ok: true, rolledBack: false, activeShortcut: prevActive };
    }

    if (isSimulatedOccupiedShortcut(trimmed)) {
      const rollbackNote = prevActive ? `（已保留原可用快捷键 ${prevActive}）` : '';
      shortcutRegistered = prevActive !== null;
      shortcutError = `快捷键 ${trimmed} 已被其他应用占用，请更换或从顶部菜单栏唤起${rollbackNote}`;
      return {
        ok: false,
        error: shortcutError,
        rolledBack: prevActive !== null,
        activeShortcut: prevActive,
      };
    }

    try {
      const ok = globalShortcut.register(trimmed, summon);
      if (!ok) {
        const rollbackNote = prevActive ? `（已保留原可用快捷键 ${prevActive}）` : '';
        shortcutRegistered = prevActive !== null;
        shortcutError = `快捷键 ${trimmed} 已被其他应用占用，请更换或从顶部菜单栏唤起${rollbackNote}`;
        return {
          ok: false,
          error: shortcutError,
          rolledBack: prevActive !== null,
          activeShortcut: prevActive,
        };
      }

      if (prevActive && prevActive.toLowerCase() !== trimmed.toLowerCase()) {
        globalShortcut.unregister(prevActive);
      }
      activeRegisteredShortcut = trimmed;
      shortcutRegistered = true;
      shortcutError = null;
      return { ok: true, rolledBack: false, activeShortcut: trimmed };
    } catch {
      const rollbackNote = prevActive ? `（已保留原可用快捷键 ${prevActive}）` : '';
      shortcutRegistered = prevActive !== null;
      shortcutError = `无效的快捷键格式：${trimmed}${rollbackNote}`;
      return {
        ok: false,
        error: shortcutError,
        rolledBack: prevActive !== null,
        activeShortcut: prevActive,
      };
    }
  }

  return {
    bind: tryBindGlobalShortcut,
    get active() { return activeRegisteredShortcut; },
    get registered() { return shortcutRegistered; },
    get error() { return shortcutError; },
    release() { globalShortcut.unregisterAll(); activeRegisteredShortcut = null; shortcutRegistered = false; },
  };
}
