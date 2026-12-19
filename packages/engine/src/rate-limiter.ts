/**
 * Per-connection Token Bucket Rate Limiter.
 * Protects the authoritative server from message floods and DoS abuse
 * while allowing legitimate rapid multi-tap minigames.
 */
export class TokenBucketRateLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private violationCount = 0;
  private lastErrorSentMs = 0;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly maxViolations: number,
    nowMs: number,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = nowMs;
  }

  consume(nowMs: number, cost = 1): {
    allowed: boolean;
    shouldDisconnect: boolean;
    shouldNotify: boolean;
  } {
    const elapsedSec = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
      this.lastRefillMs = nowMs;
    }

    if (this.tokens >= cost) {
      this.tokens -= cost;
      if (this.violationCount > 0) {
        this.violationCount = Math.max(0, this.violationCount - 1);
      }
      return { allowed: true, shouldDisconnect: false, shouldNotify: false };
    }

    this.violationCount++;
    const shouldDisconnect = this.violationCount >= this.maxViolations;
    // Throttle RATE_LIMITED notifications to at most once every 500ms so floods can't amplify outbound traffic
    const shouldNotify = !shouldDisconnect && nowMs - this.lastErrorSentMs >= 500;
    if (shouldNotify) {
      this.lastErrorSentMs = nowMs;
    }
    return { allowed: false, shouldDisconnect, shouldNotify };
  }
}
