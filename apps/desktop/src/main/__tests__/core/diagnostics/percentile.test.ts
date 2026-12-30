import { expect, it } from 'vitest';
import { percentile } from '../../../core/diagnostics/percentile';

  it('computes P50 and P95 accurately across sample distributions', () => {
    const samples = Array.from({ length: 20 }, (_, i) => (i + 1) * 5); // 5, 10, ..., 100
    expect(percentile(samples, 50)).toBe(52.5);
    expect(percentile(samples, 95)).toBe(95);
  });
