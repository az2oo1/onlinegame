export interface ClockSyncSample {
  rttMs: number;
  offsetMs: number;
}

export interface ClockSyncStats {
  synced: boolean;
  offsetMs: number;
  minRttMs: number;
  medianRttMs: number;
  uncertaintyMs: number;
  sampleCount: number;
}

/**
 * NTP-style client clock synchronizer anchored to monotonic `performance.now()`.
 * Maintains a sliding window of samples, rejects high-RTT queuing outliers by
 * keeping the lowest-RTT half, and computes the median server-clock offset.
 */
export class ClockSynchronizer {
  private readonly epochAnchor = Date.now() - performance.now();
  private readonly samples: ClockSyncSample[] = [];
  private readonly maxSamples = 9;
  private offsetMs = 0;
  private minRttMs = 0;
  private medianRttMs = 0;
  private uncertaintyMs = 0;
  private synced = false;

  /** Local monotonic clock in epoch ms (immune to system wall-clock jumps). */
  localNow(): number {
    return this.epochAnchor + performance.now();
  }

  /** Estimated authoritative server timestamp in ms. */
  serverNow(): number {
    return this.localNow() + this.offsetMs;
  }

  /** Processes a CLOCK_PONG sample using the NTP 4-timestamp formula. */
  recordPong(
    t1ClientSend: number,
    t2ServerRecv: number,
    t3ServerSend: number,
    t4ClientRecv: number,
  ): ClockSyncStats {
    const rttMs = Math.max(0, t4ClientRecv - t1ClientSend - (t3ServerSend - t2ServerRecv));
    const offsetMs = (t2ServerRecv - t1ClientSend + (t3ServerSend - t4ClientRecv)) / 2;

    this.samples.push({ rttMs, offsetMs });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // Sort by lowest RTT (least asymmetric queuing delay) and keep the best half
    const byRtt = this.samples.slice().sort((a, b) => a.rttMs - b.rttMs);
    this.minRttMs = byRtt[0]!.rttMs;
    this.medianRttMs = byRtt[Math.floor(byRtt.length / 2)]!.rttMs;

    const bestCount = Math.max(1, Math.ceil(byRtt.length / 2));
    const best = byRtt.slice(0, bestCount);
    const offsets = best.map((s) => s.offsetMs).sort((a, b) => a - b);
    this.offsetMs = offsets[Math.floor(offsets.length / 2)]!;
    this.uncertaintyMs = Math.round(this.minRttMs / 2);
    this.synced = true;

    return this.getStats();
  }

  getStats(): ClockSyncStats {
    return {
      synced: this.synced,
      offsetMs: Math.round(this.offsetMs),
      minRttMs: Math.round(this.minRttMs),
      medianRttMs: Math.round(this.medianRttMs),
      uncertaintyMs: this.uncertaintyMs,
      sampleCount: this.samples.length,
    };
  }
}
