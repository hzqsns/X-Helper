import { shortcutLabel } from '../../shared/shortcut';
import { useState } from 'react';
import { formatPartitionShortCode } from '@xh/domain';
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
  const [applyingShortcut, setApplyingShortcut] = useState(false);
  const [shortcutFeedback, setShortcutFeedback] = useState<{ error: boolean; text: string }>();
  const currentAccount = partitions.find(p => p.partitionId === selectedPartitionId);
  const demo = storageStatus === 'unmigrated_sample';
  const unavailable = storageStatus === 'core_unavailable';

  async function applyShortcut(nextShortcut: string) {
    if (applyingShortcut) return;
    setApplyingShortcut(true);
    setShortcutFeedback(undefined);
    setCustomShortcut(nextShortcut);
    try {
      const res = await onChangeShortcut(nextShortcut);
      if (res.activeShortcut) setCustomShortcut(res.activeShortcut);
      setShortcutFeedback(res.ok
        ? { error: false, text: `已启用快捷键 ${shortcutLabel(res.activeShortcut ?? nextShortcut)}` }
        : {
            error: true,
            text: res.error ?? `快捷键 ${nextShortcut} 已被占用或格式无效${res.activeShortcut ? `（已保留 ${res.activeShortcut}）` : ''}`,
          });
    } catch {
      setShortcutFeedback({ error: true, text: '暂时无法确认快捷键是否生效，请在菜单栏核对。' });
    } finally {
      setApplyingShortcut(false);
    }
  }

  return (
    <div className="xh-settings-inner">
      {(!prefs.shortcutRegistered || prefs.shortcutError) && (
        <div
          role="alert"
          className="xh-banner xh-banner-danger"
          data-testid={shortcutFeedback?.text === prefs.shortcutError ? 'shortcut-feedback' : undefined}
        >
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

      <header className="xh-settings-header">
        <div>
          <h2>设置</h2>
          <p>
            {unavailable ? '本地数据服务暂时不可读' : currentAccount ? (
              <>当前账号 @{currentAccount.displayHandle} · 尾号{' '}
                {formatPartitionShortCode(currentAccount.partitionId, partitions.map(p => p.partitionId))}
              </>
            ) : partitions.length ? '请从左侧选择要查看的账号' : '尚无共享资料'}
          </p>
        </div>
        <span className={unavailable ? 'xh-tag xh-tag-danger' : 'xh-tag'}>
          {!unavailable && <span className={demo ? 'xh-dot xh-dot-muted' : 'xh-dot'} />}
          {unavailable ? '暂不可用' : demo ? '演示模式' : '本地存储'}
        </span>
      </header>

      <section>
        <h3 className="xh-settings-section-title">通用与快捷搜索</h3>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>外观主题</div>
              <p>
                应用于桌面工作台、搜索浮窗和参考卡。
              </p>
            </div>
            <div className="xh-segmented" role="group" aria-label="外观主题">
              <button
                type="button"
                className="xh-seg-item"
                aria-pressed={prefs.theme === 'light'}
                onClick={() => void onChangeTheme('light')}
              >
                浅色
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-pressed={prefs.theme === 'dark'}
                onClick={() => void onChangeTheme('dark')}
              >
                深色
              </button>
            </div>
          </div>

          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>快捷搜索热键</div>
              <p>
                {prefs.shortcutRegistered
                  ? <>在其他应用中按 <kbd>{shortcutLabel(prefs.shortcut)}</kbd> 即可搜索。</>
                  : '选择一个未被占用的组合，或从菜单栏打开快捷搜索。'}
              </p>
              {shortcutFeedback && shortcutFeedback.text !== prefs.shortcutError && (
                <p role={shortcutFeedback.error ? 'alert' : 'status'} data-testid="shortcut-feedback">
                  {shortcutFeedback.text}
                </p>
              )}
            </div>
            <div className="xh-settings-actions xh-shortcut-presets" role="group" aria-label="预设快捷键">
              {PRESET_SHORTCUTS.map(sc => (
                <button
                  key={shortcutLabel(sc)}
                  type="button"
                  className={prefs.shortcut === sc && prefs.shortcutRegistered ? 'xh-btn-primary' : 'xh-btn'}
                  aria-pressed={prefs.shortcut === sc && prefs.shortcutRegistered}
                  disabled={applyingShortcut}
                  onClick={() => void applyShortcut(sc)}
                >
                  {shortcutLabel(sc)}
                </button>
              ))}
            </div>
          </div>

          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>自定义快捷键</div>
              <p>
                用 + 连接按键。如果组合已被占用，会保留原来可用的快捷键。
              </p>
            </div>
            <form
              className="xh-settings-actions xh-custom-shortcut"
              onSubmit={event => {
                event.preventDefault();
                void applyShortcut(customShortcut);
              }}
            >
              <input
                type="text"
                aria-label="自定义快捷键"
                value={customShortcut}
                disabled={applyingShortcut}
                onChange={e => {
                  setShortcutFeedback(undefined);
                  setCustomShortcut(e.target.value);
                }}
              />
              <button type="submit" className="xh-btn" disabled={applyingShortcut}>
                {applyingShortcut ? '正在应用…' : '应用'}
              </button>
            </form>
          </div>
        </div>
      </section>

      <section>
        <h3 className="xh-settings-section-title">网页过滤</h3>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldIcon size={15} style={{ color: 'var(--xh-accent)' }} />
                <span>首页过滤</span>
              </div>
              <p>
                {!demo
                  ? '请在浏览器扩展中查看和调整首页过滤规则。桌面端不显示实时开关状态。'
                  : prefs.simulatedPairingState === 'unpaired_sample'
                    ? '尚未连接浏览器扩展 · 请在 Chrome 扩展弹窗中开启过滤'
                    : '浏览器扩展当前处于后台休眠 · 打开 X 页面或扩展弹窗后自动同步'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="首页过滤（请在浏览器扩展中调整）"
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
        <h3 className="xh-settings-section-title">本地存储与运行方式</h3>
        <div className="xh-settings-group">
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>浏览器授权</div>
              <p>
                {unavailable ? '暂时无法核对本机资料，请先恢复本地数据服务。'
                  : partitions.length
                    ? '从菜单栏「管理浏览器授权」撤销授权，不会删除资料。若要继续在浏览器独立使用，请先在扩展「设置与存储」中导回浏览器本地存储。'
                    : '在扩展工作台「设置与存储」中点击「连接桌面」。确认配对后，回到扩展核对资料范围，再切换到桌面共享。'}
              </p>
            </div>
          </div>
          <div className="xh-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>关闭窗口与退出应用</div>
              <p>
                关闭工作台后，X-Helper 仍在菜单栏运行。选择「彻底退出」会暂停快捷搜索。使用桌面共享的账号也会暂停保存网页收藏和足迹，首页过滤仍可使用。
              </p>
            </div>
            <span className="xh-tag xh-tag-accent">菜单栏常驻</span>
          </div>

          {demo && (
            <div className="xh-settings-row">
              <div>
                <div style={{ fontWeight: 500 }}>扩展连接状态预览</div>
                <p>切换预览未连接与扩展后台休眠两种界面状态提示</p>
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
              <p>
                {metrics.diagnosticsEnabled
                  ? `统计中 · 首唤 P50=${metrics.byKind.cold_first.p50Ms ?? '-'}ms · 热唤(${metrics.byKind.warm_hidden.succeeded}/${metrics.byKind.warm_hidden.attempts}) P50=${metrics.byKind.warm_hidden.p50Ms ?? '-'}ms P95=${metrics.byKind.warm_hidden.p95Ms ?? '-'}ms · 空闲释放=${metrics.idleEvictionCount}次`
                  : '仅在当前运行期间统计搜索窗响应速度，不记录任何账号或帖子内容，关闭或切换账号即清空'}
              </p>
            </div>
            <div className="xh-settings-actions">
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
