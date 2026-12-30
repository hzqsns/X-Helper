import { describe, expect, it } from 'vitest';
import { formatPartitionShortCode } from '@xh/domain';

describe('partition short code formatting (ADR-004 / P1-01)', () => {
  it('returns the trailing 8 characters when unique and expands on suffix collision', () => {
    const idA = 'part_0100aaaa11112222';
    const idB = 'part_0200bbbb33334444';
    expect(formatPartitionShortCode(idA, [idA, idB])).toBe('11112222');
    expect(formatPartitionShortCode(idB, [idA, idB])).toBe('33334444');

    const colA = 'part_0100aaaa99998888';
    const colB = 'part_0200bbbb99998888';
    expect(formatPartitionShortCode(colA, [colA, colB])).toBe('aaaa99998888');
    expect(formatPartitionShortCode(colB, [colA, colB])).toBe('bbbb99998888');
  });
});
