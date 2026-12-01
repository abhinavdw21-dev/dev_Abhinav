/**
 * Serialises async work per key inside one process.
 *
 * The ledger head is advanced with a Mongo compare-and-set, which is correct
 * across instances but wasteful when many requests in the same process race for
 * the same tenant's head. Queueing locally turns N optimistic collisions into a
 * short sequence of successful appends.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);

    this.tails.set(key, next);
    void next
      .finally(() => {
        if (this.tails.get(key) === next) {
          this.tails.delete(key);
        }
      })
      .catch(() => undefined);

    return next;
  }
}
