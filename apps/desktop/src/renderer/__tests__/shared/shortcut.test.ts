import { expect, it } from 'vitest';
import { shortcutLabel } from '../../shared/shortcut';

it('renders desktop accelerators as platform keys and preserves custom combinations', () => {
  expect(shortcutLabel('Alt+Shift+Space', true)).toBe('⌥⇧Space');
  expect(shortcutLabel('CommandOrControl+Shift+K', true)).toBe('⌘⇧K');
  expect(shortcutLabel('CommandOrControl+Shift+K', false)).toBe('Ctrl+Shift+K');
  expect(shortcutLabel('Control+Alt+F12', false)).toBe('Ctrl+Alt+F12');
});
