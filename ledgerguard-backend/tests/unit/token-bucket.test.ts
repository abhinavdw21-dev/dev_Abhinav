import { describe, expect, it } from 'vitest';

import { TokenBucket } from '../../src/realtime/rate-limit';

describe('TokenBucket', () => {
  it('allows a burst up to capacity then denies', () => {
    const bucket = new TokenBucket(3, 1);
    expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true]);
    expect(bucket.take()).toBe(false);
  });

  it('refills over time using the injected clock', () => {
    let now = 0;
    const bucket = new TokenBucket(2, 10, () => now);

    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);

    now += 100; // 0.1s * 10/s = 1 token
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });

  it('never refills above capacity', () => {
    let now = 0;
    const bucket = new TokenBucket(1, 100, () => now);
    bucket.take();
    now += 60_000;
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });
});
