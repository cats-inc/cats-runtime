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
});
