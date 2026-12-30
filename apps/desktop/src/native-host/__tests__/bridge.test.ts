import { expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { isValidExtensionOriginArg, writeNativeFrame } from '@desktop/native-host/bridge';

it('fails closed with no trusted extension configured', () => {
  expect(isValidExtensionOriginArg('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/')).toBe(false);
});
it('limits the complete encoded frame before any write', () => {
  expect(() => writeNativeFrame(new PassThrough(), { text: '文'.repeat(360000) })).toThrow();
});
