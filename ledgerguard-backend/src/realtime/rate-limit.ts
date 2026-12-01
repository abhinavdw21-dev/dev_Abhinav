/**
 * Small in-memory token bucket for client -> server socket messages.
 * Cheap, deterministic, and it protects the process from a single noisy socket;
 * distributed limits for HTTP live in Redis.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.lastRefill = now();
  }

  take(cost = 1): boolean {
    const current = this.now();
    const elapsedSeconds = Math.max(0, current - this.lastRefill) / 1_000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillPerSecond);
    this.lastRefill = current;

    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}
