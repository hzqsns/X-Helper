import { expect, it } from 'vitest';
import { dataMode } from '../../composition/data-mode';

it('never masks a failed Core with demo content', () => {
  for (const shared of [true, false]) {
    for (const demo of [true, false]) expect(dataMode(true, shared, demo)).toBe('UNAVAILABLE');
  }
  expect(dataMode(false, false, false)).toBe('READY');
  expect(dataMode(false, true, true)).toBe('READY');
  expect(dataMode(false, false, true)).toBe('DEMO');
});
