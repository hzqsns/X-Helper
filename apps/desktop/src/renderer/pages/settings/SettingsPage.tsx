import { useState } from 'react';
import { ShieldIcon } from '../../shared/Icons';
import type { DesktopWorkbenchViewProps } from '../../shared/workbench';

const PRESET_SHORTCUTS = [
  'Alt+Shift+Space',
  'CommandOrControl+Shift+K',
  'Control+Alt+Space',
];

export function SettingsPage({
  prefs,
  partitions,
  selectedPartitionId,
  storageStatus,
  metrics,
  onChangeShortcut,
  onChangeTheme,
  onToggleSimulatedPairing,
  onToggleDiagnostics,
  onClearDiagnostics,
}: DesktopWorkbenchViewProps) {
  const [customShortcut, setCustomShortcut] = useState(prefs.shortcut);
  const [shortcutFeedback, setShortcutFeedback] = useState('');
  const [shortcutFeedbackAlert, setShortcutFeedbackAlert] = useState(false);

  const currentAccount = partitions.find(p => p.partitionId === selectedPartitionId)?.displayHandle;

  async function applyShortcut(nextShortcut: string) {
    setCustomShortcut(nextShortcut);
    const res = await onChangeShortcut(nextShortcut);
    if (res.ok) {
      setShortcutFeedbackAlert(false);
      setShortcutFeedback(`已启用快捷键：${res.activeShortcut ?? nextShortcut}`);
    } else {
      setShortcutFeedbackAlert(true);
      if (res.activeShortcut) {
        setCustomShortcut(res.activeShortcut);
      }
      setShortcutFeedback(
        res.error ??
          `快捷键 ${nextShortcut} 已被占用或格式无效${res.activeShortcut ? `（已保留 ${res.activeShortcut}）` : ''}`,
      );
    }
  }

  return (
    <div className="xh-settings-inner">
      {(!prefs.shortcutRegistered || prefs.shortcutError) && (
        <div role="alert" className="xh-banner xh-banner-danger">
          <span>
            {!prefs.shortcutRegistered ? (
              <>
                全局快捷键 <b>{prefs.shortcut}</b> 注册失败
                {prefs.shortcutError ? `：${prefs.shortcutError}` : '（已被其他应用占用），可在下方修改或从菜单栏唤起。'}
              </>
            ) : (
              prefs.shortcutError
            )}
          </span>
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 14, borderBottom: '1px solid var(--xh-border)' }}>
        <div>
          <h2 style={{ margin: '0 0 3px', fontSize: 18, fontWeight: 600 }}>设置</h2>
          <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
            {currentAccount ? `当前账号 @${currentAccount}` : '桌面偏好与浏览器同步状态'}
          </div>
        </div>
        <span className="xh-tag">
          <span className={`xh-dot ${storageStatus === 'unmigrated_sample' ? 'xh-dot-muted' : ''}`} />
          <span>{storageStatus === 'unmigrated_sample' ? '演示模式' : '本地存储'}</span>
        </span>
      </div>

      <section>
        <h4 className="xh-settings-section-title">通用与快捷搜索</h4>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>外观主题</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                浅色与深色模式独立调校对比度，适合长时间阅读
              </div>
            </div>
            <div className="xh-segmented">
              <button
                type="button"
                className="xh-seg-item"
                aria-selected={prefs.theme === 'light'}
                onClick={() => void onChangeTheme('light')}
              >
                浅色
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-selected={prefs.theme === 'dark'}
                onClick={() => void onChangeTheme('dark')}
              >
                深色
              </button>
            </div>
          </div>

          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>快捷搜索热键</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                默认使用 <code>Alt+Shift+Space</code>（<code>⌥⇧Space</code>），可在任意应用内即时唤起搜索
              </div>
              {shortcutFeedback && (
                <div
                  data-testid="shortcut-feedback"
                  style={{
                    fontSize: 12,
                    color: shortcutFeedbackAlert ? 'var(--xh-danger-text)' : 'var(--xh-accent)',
                    marginTop: 4,
                  }}
                >
                  {shortcutFeedback}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {PRESET_SHORTCUTS.map(sc => (
                <button
                  key={sc}
                  type="button"
                  className={prefs.shortcut === sc && prefs.shortcutRegistered ? 'xh-btn-primary' : 'xh-btn'}
                  onClick={() => void applyShortcut(sc)}
                >
                  {sc}
                </button>
              ))}
            </div>
          </div>

          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>自定义快捷键</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                如新组合已被占用，会自动保留原有可用快捷键
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                aria-label="自定义快捷键"
                value={customShortcut}
                onChange={e => setCustomShortcut(e.target.value)}
                style={{
                  height: 28,
                  padding: '0 10px',
                  borderRadius: 7,
                  border: '1px solid var(--xh-border-strong)',
                  background: 'var(--xh-canvas)',
                  width: 185,
                  fontSize: 12.5,
                }}
              />
              <button type="button" className="xh-btn" onClick={() => void applyShortcut(customShortcut)}>
                应用
              </button>
            </div>
          </div>
        </div>
      </section>

      <section>
        <h4 className="xh-settings-section-title">网页过滤</h4>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldIcon size={15} style={{ color: 'var(--xh-accent)' }} />
                <span>首页过滤</span>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                {storageStatus !== 'unmigrated_sample'
                  ? '请在浏览器扩展中查看和调整首页过滤规则。'
                  : prefs.simulatedPairingState === 'unpaired_sample'
                    ? '尚未连接浏览器扩展 · 请在 Chrome 扩展弹窗中开启过滤'
                    : '浏览器扩展当前处于后台休眠 · 打开 X 页面或扩展弹窗后自动同步'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="首页过滤（桌面未连接禁用）"
              aria-checked="false"
              aria-disabled="true"
              disabled
              className="xh-switch"
              data-testid="ext-filter-switch-disabled"
            />
          </div>
        </div>
      </section>

      <section>
        <h4 className="xh-settings-section-title">本地存储与运行方式</h4>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>关闭窗口与退出应用</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                关闭工作台窗口会自动释放页面内存，并保留顶部菜单栏图标继续响应快捷键与网页收藏；从菜单栏选择「彻底退出」期间将暂停新增网页共享收藏。
              </div>
            </div>
            <span className="xh-tag xh-tag-accent">菜单栏常驻中</span>
          </div>

          {storageStatus === 'unmigrated_sample' && (
            <div className="xh-settings-row">
              <div>
                <div style={{ fontWeight: 500 }}>扩展连接状态预览</div>
                <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                  切换预览未连接与扩展后台休眠两种界面状态提示
                </div>
              </div>
              <button type="button" className="xh-btn" onClick={() => void onToggleSimulatedPairing()}>
                {prefs.simulatedPairingState === 'unpaired_sample' ? '预览扩展休眠态' : '恢复未连接演示态'}
              </button>
            </div>
          )}
        </div>
      </section>

      {onToggleDiagnostics && metrics && (
        <details open={metrics.diagnosticsEnabled} style={{ borderTop: '1px solid var(--xh-border)', paddingTop: 12 }}>
          <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 500, color: 'var(--xh-text-secondary)' }}>
            高级与性能诊断
          </summary>
          <div className="xh-settings-row" style={{ borderBottom: 0 }}>
            <div>
              <div style={{ fontWeight: 500 }}>临时响应耗时统计（默认关闭）</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                {metrics.diagnosticsEnabled
                  ? `统计中 · 首唤 P50=${metrics.byKind.cold_first.p50Ms ?? '-'}ms · 热唤(${metrics.byKind.warm_hidden.succeeded}/${metrics.byKind.warm_hidden.attempts}) P50=${metrics.byKind.warm_hidden.p50Ms ?? '-'}ms P95=${metrics.byKind.warm_hidden.p95Ms ?? '-'}ms · 空闲释放=${metrics.idleEvictionCount}次`
                  : '仅在当前运行期间统计搜索窗响应速度，不记录任何账号或帖子内容，关闭或切换账号即清空'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {metrics.diagnosticsEnabled && onClearDiagnostics && (
                <button type="button" className="xh-btn" onClick={() => void onClearDiagnostics()}>
                  清空统计
                </button>
              )}
              <button
                type="button"
                className="xh-btn"
                data-testid="toggle-desktop-diagnostics"
                onClick={() => void onToggleDiagnostics(!metrics.diagnosticsEnabled)}
              >
                {metrics.diagnosticsEnabled ? '关闭统计' : '开启统计'}
              </button>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
