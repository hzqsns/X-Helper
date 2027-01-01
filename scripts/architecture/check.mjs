import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, matchesGlob, relative, resolve } from 'node:path';
import { isBuiltin } from 'node:module';
import ts from 'typescript';
import { aliases, projects } from './zones.mjs';

const errors = [];
function scan(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const file = relative('.', resolve(path, entry.name));
    if (entry.isDirectory()) return entry.name.startsWith('.') ||
      ['node_modules', 'dist', 'test-results', 'coverage', 'playwright-report'].includes(entry.name) ? [] : scan(file);
    return [file];
  });
}
function checkTest(file) {
  const projectsFound = projects.filter(p => matchesGlob(file, p.test.include[0]));
  if (projectsFound.length !== 1) errors.push(file + ' must belong to exactly one Vitest project');
  if (/^tests\/(contracts|integration)\//.test(file)) return;
  const source = file.replace(/main\/__tests__\/(ipc|preload|messaging)\//, '$1/')
    .replace('/__tests__/', '/').replace(/\.test\.tsx?$/, '');
  if (!['.ts', '.tsx'].some(ext => existsSync(source + ext) && statSync(source + ext).isFile())) errors.push(file + ' missing mirrored source');
}
function checkImport(file, spec) {
  const fail = reason => errors.push(file + ' -> ' + spec + ' (' + reason + ')');
  if (spec.startsWith('@xh/') && !Object.hasOwn(aliases, spec)) return fail('unpublished module');
  const target = spec.startsWith('.') ? relative('.', resolve(dirname(file), spec)) :
    Object.hasOwn(aliases, spec) ? relative('.', aliases[spec]) : spec;
  const workspace = file.split('/').slice(0, 2).join('/');
  const other = target.split('/').slice(0, 2).join('/');
  if (/^@(desktop|extension)\//.test(spec) || target.startsWith('tests/') || target.includes('__tests__') ||
    (/^(apps|packages)\//.test(target) && workspace !== other && !spec.startsWith('@xh/'))) fail('private path');
  if (workspace === 'packages/contracts' || workspace === 'packages/domain') {
    if (!spec.startsWith('.') && !(workspace.endsWith('domain') && spec === '@xh/contracts')) fail('impure');
  }
  if (workspace === 'packages/data-service' && (spec === 'electron' || spec.startsWith('react'))) fail('host');
  if (workspace === 'packages/ui' && !spec.startsWith('.') &&
      !/^(react|react-dom|@xh\/(contracts|domain|ui))(\/|$)/.test(spec)) fail('shared UI must use host ports');
  if (spec === 'node:sqlite' && !file.startsWith('packages/data-service/engine/')) fail('SQLite outside engine');
  if (file.includes('/native-host/') && !(isBuiltin(spec) || spec === '@xh/data-service/protocol' || target.includes('/native-host/'))) fail('host bridge');
  if ((file.includes('/renderer/') || workspace === 'apps/extension') &&
      (isBuiltin(spec) || spec === 'electron' || spec.startsWith('@xh/data-service') || file.includes('/renderer/') && target.includes('/main/'))) fail('renderer or extension');
  if (file.includes('/main/') && target.includes('/renderer/')) fail('main to renderer');
  const business = file.match(/\/business\/([^/]+)/)?.[1];
  if (business && (target.includes('/business/') && !target.includes('/business/' + business + '/') ||
    spec === 'electron' || isBuiltin(spec))) fail('business');
  if (file.includes('/renderer/pages/') && target.includes('/renderer/pages/') &&
    file.split('/pages/')[1].split('/')[0] !== target.split('/pages/')[1].split('/')[0]) fail('page to page');
  if (file.includes('/renderer/') && /\/(preload|native-host)\//.test(target)) fail('renderer to privileged code');
  if (file.includes('/preload/') && !(spec === 'electron' || spec === '@xh/contracts' || target.includes('/ipc/') || target.includes('/preload/'))) fail('preload');
  if (business && target.includes('/composition/')) fail('business to composition');
  if (file.startsWith('packages/data-service/server/') && target.startsWith('packages/data-service/engine/')
      && target !== 'packages/data-service/engine/models') fail('server to worker internals');
  if (file.includes('/main/core/') && target.includes('/business/')) fail('core to business');
}
for (const [name, path] of Object.entries(aliases)) {
  if (!existsSync(path)) errors.push(name + ' missing public entry');
}
const files = scan('.');
const scripts = Object.values(JSON.parse(readFileSync('package.json', 'utf8')).scripts);
for (const file of files.filter(f => f.startsWith('tests/'))) {
  if (!/^tests\/(fixtures|contracts|integration|e2e)\//.test(file)) errors.push(file + ' invalid root');
  if (file.startsWith('tests/e2e/') && !scripts.some(script => script.includes('node ' + file))) {
    errors.push(file + ' missing E2E runner');
  }
}
for (const file of files) {
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) { checkTest(file); continue; }
  if (!/^(apps|packages)\/.*\.[cm]?[jt]sx?$/.test(file) || file.endsWith('build.mjs')) continue;
  const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  function visit(n) {
    if (/^packages\/(contracts|domain)\//.test(file) && (
      ts.isCallExpression(n) && ['Date.now', 'Math.random', 'crypto.randomUUID'].includes(n.expression.getText(ast)) ||
      ts.isNewExpression(n) && n.expression.getText(ast) === 'Date' && !n.arguments?.length
    )) errors.push(file + ' must inject time and randomness');
    if ((file.startsWith('packages/ui/') || file.startsWith('apps/desktop/src/renderer/')) &&
        file !== 'apps/desktop/src/renderer/runtime/bridge.ts' &&
        ((ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'xhelperDesktop')) {
      errors.push(file + ' must use runtime/bridge');
    }
    const arg = ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? n.moduleSpecifier :
      ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.text === 'require') ?
        n.arguments[0] : ts.isImportTypeNode(n) ? n.argument.literal : undefined;
    if (arg && ts.isStringLiteral(arg)) checkImport(file, arg.text);
    ts.forEachChild(n, visit);
  }
  visit(ast);
}
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.log('Architecture and test layout OK');
