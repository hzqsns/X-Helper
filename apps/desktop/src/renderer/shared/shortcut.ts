// Keep Electron's accelerator syntax in preferences and the editable field.
// Read-only labels use the keys on the current platform.
export function shortcutLabel(shortcut: string, mac = navigator.platform.startsWith('Mac')): string {
  const modifiers: Record<string, string> = mac
    ? { CommandOrControl: '⌘', CmdOrCtrl: '⌘', Command: '⌘', Alt: '⌥', Option: '⌥', Shift: '⇧', Control: '⌃', Ctrl: '⌃' }
    : { CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Control: 'Ctrl' };
  return shortcut.split('+').map(key => modifiers[key] ?? key).join(mac ? '' : '+');
}
