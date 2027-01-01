import js from '@eslint/js';
import globals from 'globals';
import ts from 'typescript-eslint';
import { zones } from './scripts/architecture/zones.mjs';

export default [
  { ignores: ['.output/**', '.wxt/**', '.local-only/**', '.pnpm-store/**', 'test-results/**', '**/dist/**'] },
  js.configs.recommended, ...ts.configs.recommended,
  { languageOptions: { globals: { ...globals.browser, ...globals.node, chrome: 'readonly' } } },
  ...zones.map(([name, root]) => ({
    files: [root + '/**/*.{ts,tsx}'], ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-globals': ['error', ...(['domain', 'contracts'].includes(name)
        ? ['process', 'document', 'window', 'chrome', 'browser', 'indexedDB', 'fetch', 'crypto', 'setTimeout']
        : name === 'entrypoints' ? ['process', 'indexedDB'] : name === 'ui' ? ['process', 'chrome', 'browser', 'indexedDB'] : name.endsWith('-renderer') ? ['process', 'indexedDB'] : ['document', 'window'])],
    },
  })),
  {
    files: ['apps/**/src/renderer/**/*.{ts,tsx}', 'apps/**/src/main/business/**/*.ts'],
    ignores: ['**/__tests__/**', '**/renderer/runtime/**'],
    rules: { 'no-restricted-globals': ['error', 'chrome', 'browser', 'indexedDB', 'process'] },
  },
  {
    files: ['apps/**/src/main/business/**/*.{ts,tsx}'], ignores: ['**/__tests__/**'],
    rules: { 'no-restricted-globals': ['error', 'chrome', 'browser', 'indexedDB', 'process', 'document', 'window'] },
  },
  {
    files: ['apps/**/src/renderer/**/*.{ts,tsx}'], ignores: ['**/__tests__/**'],
    rules: { 'no-restricted-syntax': ['error', {
      selector: "CallExpression[callee.object.object.property.name='storage'][callee.property.name=/^(set|remove|clear)$/]",
      message: '数据只能由 main 写入',
    }] },
  },
];
