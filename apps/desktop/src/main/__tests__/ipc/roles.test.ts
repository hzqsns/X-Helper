import { describe, expect, it } from 'vitest';
import { isAllowed } from '../../../ipc/roles';

describe('desktop IPC role least-privilege matrix', () => {
  it('exposes recall data and notification configuration strictly to workbench only', () => {
    const recallChannels = [
      'listRecallPartitions',
      'runRecall',
      'grantRecallManagement',
      'requestRecallNotificationPermission',
      'clearRecallNotice',
    ] as const;

    for (const method of recallChannels) {
      expect(isAllowed('workbench', method)).toBe(true);
      expect(isAllowed('palette', method)).toBe(false);
      expect(isAllowed('reference', method)).toBe(false);
    }

    // Palette may jump to workbench sections (including recall) without direct recall store access
    expect(isAllowed('palette', 'openWorkbenchSection')).toBe(true);
    expect(isAllowed('reference', 'openWorkbenchSection')).toBe(false);
  });
});

it('limits destructive bookmark actions to the library workbench', () => {
  expect(isAllowed('workbench', 'deleteBookmark')).toBe(true);
  expect(isAllowed('palette', 'deleteBookmark')).toBe(false);
  expect(isAllowed('reference', 'deleteBookmark')).toBe(false);
});
