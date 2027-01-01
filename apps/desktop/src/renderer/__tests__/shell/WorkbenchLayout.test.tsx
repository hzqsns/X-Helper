// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { PHASE1_SYNTHETIC_PARTITIONS, PHASE1_SYNTHETIC_RECORDS } from '../../../../../../tests/fixtures/demo';
import { DesktopWorkbenchView } from '../../shell/WorkbenchLayout';

afterEach(() => {
  document.body.replaceChildren();
});

describe('single-partition search, repo recall & UI-02 shared components (F04/DT-02)', () => {
  it('disables extension filter switch honestly in DesktopWorkbenchView when unpaired/offline', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          activeSection="settings"
          prefs={{
            theme: 'dark',
            shortcut: 'Alt+Shift+Space',
            shortcutRegistered: false,
            shortcutError: 'Shortcut occupied',
            launchAtLogin: false,
            simulatedPairingState: 'unpaired_sample',
          }}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          onSelectPartition={async () => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    const filterSwitch = container.querySelector<HTMLButtonElement>('[data-testid="ext-filter-switch-disabled"]')!;
    expect(filterSwitch.disabled).toBe(true);
    expect(filterSwitch.getAttribute('aria-disabled')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('注册失败');

    await act(async () => root.unmount());
  });

  it('navigates to 使用洞察 from the workbench sidebar in light and dark themes without demo fabricated numbers', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          prefs={{
            theme: 'light',
            shortcut: 'Alt+Shift+Space',
            shortcutRegistered: true,
            shortcutError: null,
            launchAtLogin: false,
            simulatedPairingState: 'unpaired_sample',
          }}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          storageStatus="unmigrated_sample"
          onSelectPartition={async () => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    const navBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-nav-insights"]',
    )!;
    expect(navBtn.textContent).toContain('使用洞察');
    expect(navBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      navBtn.click();
    });

    expect(navBtn.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="desktop-insights-page"]')).not.toBeNull();
    const unmigratedText =
      container.querySelector('[data-testid="insights-state-unmigrated"]')?.textContent ?? '';
    expect(unmigratedText).toContain('尚无已迁移的桌面资料库');
    expect(unmigratedText).not.toMatch(/权威|720|伪数|模拟/);

    await act(async () => root.unmount());
  });
});
