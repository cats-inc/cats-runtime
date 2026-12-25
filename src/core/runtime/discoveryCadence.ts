import { defaultNativeDiscoveryIntervalMs } from '../../backends/cli/config.js';
import { sessionActivity } from '../../backends/cli/pool/sessionView.js';
import type { RuntimeConfig, SessionInfo } from '../types.js';
import { getRuntimeConfigEnv } from '../config.js';

// A visible Dashboard renews this on its existing five-second refresh.
// Tolerate one missed refresh without dropping an active viewer into idle mode.
const VIEW_WINDOW_MS = 12_000;

export type CheckListing = (
  sessions: ReadonlyArray<{ providerSessionId: string; lastActivity?: string }>,
) => void;

export function usesAdaptiveDiscovery(config: RuntimeConfig): boolean {
  const env = getRuntimeConfigEnv(config);
  return config.nativeDiscoveryIntervalMs === defaultNativeDiscoveryIntervalMs()
    && !(env.CATS_RUNTIME_NATIVE_DISCOVERY_INTERVAL_MS || env.NATIVE_DISCOVERY_INTERVAL_MS)?.trim();
}

/** One per target. The existing interval is a cheap tick, never a scan queue. */
export class DiscoveryCadence {
  private nextScan = 0;
  private delay = 0;
  private lastScan?: number;
  private lastComplete?: number;

  constructor(
    private readonly baseMs: number,
    private readonly maxMs: number,
    /** Shortest gap between background scans, for targets whose listing is expensive. */
    private readonly minMs = baseMs,
  ) {}

  /** Called only on a free tick. A missed or failed scan cannot block future ticks. */
  due(viewedAt?: number, now = Date.now()): boolean {
    const visible = viewedAt !== undefined && now >= viewedAt && now - viewedAt < VIEW_WINDOW_MS;
    // A setInterval tick can arrive a millisecond early.
    if (this.lastScan !== undefined && now >= this.lastScan
      && (now < this.lastScan + this.minMs - 50 || (!visible && now < this.nextScan))) {
      return false;
    }
    this.lastScan = now;
    this.delay = visible || !this.delay ? this.minMs : Math.min(this.delay * 2, this.maxMs);
    this.nextScan = now + this.delay - 50;
    return true;
  }

  completed(): void {
    this.lastComplete = Date.now();
  }

  /** Do not extend the ordinary freshness window for a destructive action. */
  async confirm(
    session: SessionInfo,
    liveMs: number,
    refresh: (check: CheckListing) => Promise<void>,
  ): Promise<boolean> {
    const now = Date.now();
    if (this.lastComplete !== undefined && now >= this.lastComplete
      && now - this.lastComplete <= this.baseMs) return true;

    // A stopped provider can report an empty listing. A preflight must never
    // prune anything, or certify freshness for a different session.
    let idle = false;
    await refresh((sessions) => {
      const match = sessions.find(item => item.providerSessionId === session.providerSessionId);
      if (!match) return;
      this.observe([match], liveMs);
      idle = sessionActivity({ ...session, lastActivity: match.lastActivity ?? session.lastActivity },
        { externalSessionLiveWindowMs: liveMs }) === 'inactive';
    });
    return idle;
  }

  /** Preserve the shortest cadence while the provider reports live external work. */
  observe(sessions: ReadonlyArray<{ lastActivity?: string }>, liveMs: number): void {
    if (liveMs <= 0) return;
    const now = Date.now();
    if (sessions.some(({ lastActivity }) => {
      const age = lastActivity ? now - Date.parse(lastActivity) : NaN;
      return age >= 0 && age <= liveMs;
    })) {
      this.delay = 0;
      this.nextScan = 0;
    }
  }
}
