import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECALL_NOTIFY_TIME,
  RECALL_CLOCK_ERROR_THRESHOLD_DAYS,
  createDefaultRecallHostState,
  isRecallHostState,
  isValidRecallNotifyTime,
  type RecallHostState,
} from '../recall-host';

describe('recall-host contracts', () => {
  it('validates strict 24-hour HH:mm local notification time strings', () => {
    expect(DEFAULT_RECALL_NOTIFY_TIME).toBe('09:00');
    expect(RECALL_CLOCK_ERROR_THRESHOLD_DAYS).toBe(3);

    expect(isValidRecallNotifyTime('00:00')).toBe(true);
    expect(isValidRecallNotifyTime('09:00')).toBe(true);
    expect(isValidRecallNotifyTime('19:45')).toBe(true);
    expect(isValidRecallNotifyTime('23:59')).toBe(true);

    expect(isValidRecallNotifyTime('9:00')).toBe(false);
    expect(isValidRecallNotifyTime('24:00')).toBe(false);
    expect(isValidRecallNotifyTime('09:60')).toBe(false);
    expect(isValidRecallNotifyTime('-01:00')).toBe(false);
    expect(isValidRecallNotifyTime('09:00:00')).toBe(false);
    expect(isValidRecallNotifyTime(' 09:00 ')).toBe(false);
    expect(isValidRecallNotifyTime('')).toBe(false);
    expect(isValidRecallNotifyTime(900)).toBe(false);
    expect(isValidRecallNotifyTime(null)).toBe(false);
  });

  it('creates a fail-closed, JSON-serializable default RecallHostState', () => {
    const host = createDefaultRecallHostState();
    expect(host).toEqual({
      planPartitionId: null,
      planEpoch: 0,
      enabled: false,
      time: '09:00',
      planVersion: 0,
      effectiveFromDate: null,
      lastTimeZone: null,
      nextAtMs: null,
      occupiedDay: null,
      lastCheckedDay: null,
      checkedPartitionIds: [],
      clockCorrectedDay: null,
      delivery: null,
      clickToken: null,
      pendingWithdrawToken: null,
    });

    const roundTripped: unknown = JSON.parse(JSON.stringify(host));
    expect(isRecallHostState(roundTripped)).toBe(true);
  });

  it('validates minimal, full, and malformed RecallHostState payloads', () => {
    expect(isRecallHostState({ planPartitionId: null, planEpoch: 0 })).toBe(true);

    const activeHost: RecallHostState = {
      planPartitionId: 'part_mori_01',
      planEpoch: 2,
      enabled: true,
      time: '08:30',
      planVersion: 4,
      effectiveFromDate: '2026-12-31',
      lastTimeZone: 'Asia/Shanghai',
      nextAtMs: 1798677000000,
      occupiedDay: '2026-12-30',
      lastCheckedDay: '2026-12-29',
      checkedPartitionIds: ['part_mori_01'],
      clockCorrectedDay: null,
      delivery: {
        token: 'tok_opaque_001',
        partitionId: 'part_mori_01',
        authorityEpoch: 2,
        localDate: '2026-12-30',
        planVersion: 4,
        authRev: 1,
        state: 'accepted',
        occupiedAtMs: 1798590600000,
        settledAtMs: 1798590600120,
      },
      clickToken: {
        token: 'tok_opaque_001',
        partitionId: 'part_mori_01',
        authorityEpoch: 2,
        localDate: '2026-12-30',
        planVersion: 4,
        authRev: 1,
      },
      pendingWithdrawToken: null,
    };
    expect(isRecallHostState(activeHost)).toBe(true);

    expect(isRecallHostState(null)).toBe(false);
    expect(isRecallHostState([])).toBe(false);
    expect(isRecallHostState({ planPartitionId: '', planEpoch: 0 })).toBe(false);
    expect(isRecallHostState({ planPartitionId: null, planEpoch: -1 })).toBe(false);
    expect(isRecallHostState({ planPartitionId: null, planEpoch: 0, time: '25:00' })).toBe(false);
    expect(isRecallHostState({ planPartitionId: null, planEpoch: 0, occupiedDay: '2026/12/31' })).toBe(false);
    expect(isRecallHostState({ planPartitionId: null, planEpoch: 0, checkedPartitionIds: [123] })).toBe(false);
    expect(isRecallHostState({ planPartitionId: null, planEpoch: 0, pendingWithdrawToken: '' })).toBe(false);
    expect(
      isRecallHostState({
        planPartitionId: 'part_mori_01',
        planEpoch: 1,
        delivery: {
          token: 'tok_1',
          partitionId: 'part_mori_01',
          authorityEpoch: 1,
          localDate: '2026-12-31',
          planVersion: 1,
          authRev: 0,
          state: 'unknown',
          occupiedAtMs: 1,
          settledAtMs: null,
        },
      }),
    ).toBe(false);
  });
});
