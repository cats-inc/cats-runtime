import { describe, expect, it } from 'vitest';
import { DiscoveryCadence } from './discoveryCadence.js';

describe('background discovery', () => {
  it('limits native reconciliation to one minute and recovers from clock rollback', () => {
    const cadence = new DiscoveryCadence(5000, 60_000);
    const scans = [];
    for (let seconds = 0; seconds <= 200; seconds += 5) {
      if (cadence.due(undefined, seconds * 1000)) scans.push(seconds);
    }
    expect(scans).toEqual([0, 5, 15, 35, 75, 135, 195]);
    expect(cadence.due(undefined, 1000)).toBe(true);
  });

  it('resets only the target with recent external activity', () => {
    const active = new DiscoveryCadence(5000, 60_000);
    const inactive = new DiscoveryCadence(5000, 60_000);
    const now = Date.now();
    for (const target of [active, inactive]) {
      expect(target.due(undefined, now - 5_000)).toBe(true);
      expect(target.due(undefined, now)).toBe(true);
    }
    inactive.observe([{ lastActivity: new Date(now - 20_000).toISOString() }], 15_000);
    active.observe([{ lastActivity: new Date(now - 2_000).toISOString() }], 15_000);
    expect(inactive.due(undefined, now + 5_000)).toBe(false);
    expect(active.due(undefined, now + 5_000)).toBe(true);
  });

  it('keeps the minimum gap for expensive targets while viewed or externally active', () => {
    const start = Date.now();
    const scans = (each: (cadence: DiscoveryCadence, now: number) => number | undefined) => {
      const cadence = new DiscoveryCadence(5000, 1_800_000, 60_000);
      const seen = [];
      for (let seconds = 0; seconds <= 200; seconds += 5) {
        const now = start + seconds * 1000;
        if (cadence.due(each(cadence, now), now)) seen.push(seconds);
      }
      return seen;
    };
    expect(scans(() => undefined)).toEqual([0, 60, 180]);
    expect(scans((_cadence, now) => now)).toEqual([0, 60, 120, 180]);
    expect(scans((cadence) => {
      cadence.observe([{ lastActivity: new Date().toISOString() }], 15_000);
      return undefined;
    })).toEqual([0, 60, 120, 180]);
  });
});
