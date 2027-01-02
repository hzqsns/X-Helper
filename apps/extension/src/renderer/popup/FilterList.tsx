import { useLayoutEffect, useRef, useState } from 'react';
import { handleOf, type Settings } from '@xh/domain';
import './FilterList.css';

type Field = 'blocked' | 'allowed';
type Editor = { mode: 'add' | 'edit' | 'import'; text: string };

export type FilterDraft = Pick<Settings, Field | 'enabled' | 'revision'> & {
  editors?: Partial<Record<Field, Editor>>;
};

const titles = { blocked: '个人过滤', allowed: '白名单' };
const modes = { add: '添加账号', edit: '批量编辑', import: '导入文本' };

function preview(editor: Editor, current: string[]) {
  if (editor.text.length > 64_000) return { error: '文本过长，请分批导入。' };
  const before = new Set(current);
  const next = editor.mode === 'edit' ? new Set<string>() : new Set(before);
  for (const [index, line] of editor.text.split(/\r?\n/).entries()) {
    const name = line.trim();
    if (editor.mode !== 'add' && (!name || name.startsWith('#'))) continue;
    const handle = handleOf(name);
    if (!handle) return { error: `第 ${index + 1} 行需要填写单个 @用户名。` };
    next.add(handle);
    if (next.size > 2000) return { error: '每份名单最多支持 2,000 个账号。' };
  }
  const added = [...next].filter(name => !before.has(name)).length;
  const removed = before.size + added - next.size;
  if (editor.mode === 'add' && !added) return { error: '这个账号已在名单中。' };
  return { names: [...next], added, removed };
}

function ImportFile({ editor, onLoad }: { editor: Editor; onLoad: (text: string) => void }) {
  const [error, setError] = useState('');
  const current = useRef({ editor, onLoad });
  useLayoutEffect(() => { current.current = { editor, onLoad }; }, [editor, onLoad]);
  async function read(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    setError('');
    if (file.size > 256_000) {
      setError('文件过大，请拆分为较小的文本文件。');
      return;
    }
    try {
      const text = await file.text();
      if (!input.isConnected || input.files?.[0] !== file) return;
      if (current.current.editor !== editor) {
        setError('已保留刚编辑的内容。如需替换，请重新选择文件。');
        input.value = '';
        return;
      }
      current.current.onLoad(text);
    } catch {
      if (!input.isConnected || input.files?.[0] !== file) return;
      setError('读取失败，请选择 UTF-8 文本文件或直接粘贴。');
    }
  }
  return (
    <>
      <input type="file" accept="text/plain,.txt" aria-label="选择文本文件"
        onChange={event => void read(event.currentTarget)} />
      {error && <span role="alert" className="xh-ext-alert">{error}</span>}
    </>
  );
}

export function FilterList({ field, value, onChange }: {
  field: Field;
  value: FilterDraft;
  onChange: (next: FilterDraft) => void;
}) {
  const [search, setSearch] = useState('');
  const [attempted, setAttempted] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const title = titles[field];
  const names = value[field];
  const query = search.trim().replace(/^@/, '').toLowerCase();
  const matches = query ? names.filter(name => name.includes(query)) : names;
  const allowed = new Set(value.allowed);
  const editor = value.editors?.[field];
  const result = editor && preview(editor, names);

  const controls = useRef<HTMLDivElement>(null);
  const previousMode = useRef<Editor['mode']>(undefined);
  const mode = editor?.mode;
  useLayoutEffect(() => {
    if (!mode && previousMode.current) {
      controls.current?.querySelector<HTMLButtonElement>(`[data-mode="${previousMode.current}"]`)?.focus();
    }
    previousMode.current = mode;
  }, [mode]);

  function edit(next?: Editor, list = names) {
    setAttempted(false);
    onChange({ ...value, [field]: list, editors: { ...value.editors, [field]: next } });
  }

  function apply() {
    if (!result?.names) {
      setAttempted(true);
      return;
    }
    setSearch('');
    edit(undefined, result.names);
  }

  return (
    <section className="xh-filter-list" aria-label={title + '管理'}>
      <div className="xh-filter-tools" ref={controls}>
        <h2>{title}<span aria-live="polite">{query ? `${matches.length} / ${names.length}` : names.length}</span></h2>
        {!editor && (['import', 'edit', 'add'] as const).map(mode => (
          <button key={mode} type="button" data-mode={mode}
            className={mode === 'add' ? 'xh-ext-btn' : 'xh-ext-link-btn'}
            onClick={() => edit({ mode, text: mode === 'edit' ? names.map(name => '@' + name).join('\n') : '' })}>
            {mode === 'add' && <svg width="14" height="14" aria-hidden="true" viewBox="0 0 16 16">
              <path d="M2 8h12M8 2v12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>}
            {modes[mode]}
          </button>
        ))}
      </div>
      <label className="xh-filter-search" hidden={!!editor}>
        <svg width="16" height="16" aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6">
          <circle cx="8.5" cy="8.5" r="6" /><path d="m13 13 4.5 4.5" strokeLinecap="round" />
        </svg>
        <input ref={searchRef} className="xh-ext-input" type="search" value={search}
          placeholder="搜索用户名" aria-label={'搜索' + title + '中的用户名'} spellCheck={false}
          onChange={event => setSearch(event.currentTarget.value)} />
      </label>

      {editor ? (
        <div className="xh-filter-editor" onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') edit();
          const single = event.target instanceof HTMLInputElement && editor.mode === 'add';
          const batch = event.target instanceof HTMLTextAreaElement && (event.ctrlKey || event.metaKey);
          if (event.key === 'Enter' && (single || batch)) {
            event.preventDefault();
            apply();
          }
        }}>
          {editor.mode === 'add' ? (
            <input autoFocus className="xh-ext-input" aria-label="添加用户名" placeholder="@用户名"
              spellCheck={false} value={editor.text} onChange={event => edit({ ...editor, text: event.currentTarget.value })} />
          ) : (
            <>
              <p>{editor.mode === 'edit' ? '编辑完整名单，删除一行即可移除该账号。' : '粘贴文本或选择文件，新账号将追加到名单。'}
                每行一个 @用户名，自动去重。</p>
              {editor.mode === 'import' && <ImportFile editor={editor} onLoad={text => edit({ ...editor, text })} />}
              <textarea autoFocus name={field} rows={6} aria-label={modes[editor.mode] + ' · ' + title}
                className="xh-ext-textarea" value={editor.text} spellCheck={false} placeholder="每行一个 @用户名"
                onChange={event => edit({ ...editor, text: event.currentTarget.value })} />
            </>
          )}
          {attempted && result?.error && <p role="alert" className="xh-ext-alert">{result.error}</p>}
          <div className="xh-filter-tools">
            <span role="status">
              {editor.mode !== 'add' && result?.names && `新增 ${result.added} 个 · 移除 ${result.removed} 个`}
            </span>
            <button type="button" className="xh-ext-btn" onClick={() => edit()}>取消</button>
            <button type="button" className="xh-ext-btn xh-ext-btn-primary" onClick={apply}>
              {editor.mode === 'add' ? '添加' : '应用更改'}
            </button>
          </div>
        </div>
      ) : matches.length ? (
        <ul aria-label={title + '账号'}>
          {matches.map(name => (
            <li key={name}>
              <span className="xh-filter-initial" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
              <bdi>@{name}</bdi>
              {field === 'blocked' && allowed.has(name) && <span className="xh-filter-priority">白名单优先</span>}
              <button type="button" className="xh-ext-link-btn" aria-label={`从${title}移除 @${name}`}
                onClick={event => {
                  const row = event.currentTarget.closest('li');
                  const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
                  (adjacent?.querySelector('button') ?? searchRef.current)?.focus();
                  onChange({ ...value, [field]: names.filter(item => item !== name) });
                }}>移除</button>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status" className="xh-filter-empty">
          {query ? '没有匹配的账号' : '还没有账号，点击「添加账号」或从原帖盾牌加入。'}
        </p>
      )}
    </section>
  );
}
