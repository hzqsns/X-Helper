import { describe, expect, it } from 'vitest';
import { pairingDetail, recallGrantDetail } from '../../../business/pairing';

describe('desktop pairing and recall sub-scope confirmation details', () => {
  it('formats initial browser pairing proposal details', () => {
    const text = pairingDetail({
      profileLabel: 'Work Profile',
      incomingHandle: 'mori',
      requestedPartitionId: 'part_01mori8899',
      capabilities: ['read_search', 'manage_settings'],
    });
    expect(text).toContain('Work Profile');
    expect(text).toContain('@mori');
    expect(text).toContain('part_01mori8899');
    expect(text).toContain('检索分区资料、管理设置');
  });

  it('formats recall management sub-scope approval and lost-receipt reissue prompts', () => {
    const initial = recallGrantDetail({
      pairingId: 'pair_01',
      profileLabel: 'Chrome Profile A',
      partitionId: 'part_01mori8899',
      displayHandle: '@mori',
      stableAccountId: 'acct_1001',
      capabilities: ['read_search', 'manage_settings'],
      currentAuthRev: 2,
    });
    expect(initial).toContain('Chrome Profile A');
    expect(initial).toContain('@mori');
    expect(initial).not.toContain('@@mori');
    expect(initial).toContain('part_01mori8899');
    expect(initial).toContain('管理「那年今日」回顾开关');
    expect(initial).toContain('旧凭据立即失效');

    const reissue = recallGrantDetail({
      pairingId: 'pair_01',
      profileLabel: 'Chrome Profile A',
      partitionId: 'part_01mori8899',
      displayHandle: 'mori',
      stableAccountId: 'acct_1001',
      capabilities: ['read_search', 'manage_settings'],
      currentAuthRev: 3,
      isReissue: true,
    });
    expect(reissue).toContain('未收到新凭据回执');
    expect(reissue).toContain('确认重发');
  });
});
