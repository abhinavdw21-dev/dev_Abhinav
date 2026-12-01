import type { Logger } from '../logger';
import type { RealtimePublisher } from './publisher';

interface DispatcherDependencies {
  publisher: RealtimePublisher;
  logger: Logger;
  intervalMs: number;
}

/**
 * Outbox worker. Runs inside every API instance; delivery is idempotent because
 * marking `dispatchedAt` is a plain update, so two instances racing only causes
 * a duplicate browser event (clients dedupe by `seq`), never a lost one.
 */
export class RealtimeDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(private readonly deps: DispatcherDependencies) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.deps.intervalMs);
    this.timer.unref();
    this.deps.logger.info({ intervalMs: this.deps.intervalMs }, 'realtime dispatcher started');
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.deps.logger.info('realtime dispatcher stopped');
  }

  async tick(): Promise<number> {
    if (this.inFlight) return 0;
    this.inFlight = true;
    try {
      return await this.deps.publisher.deliverPending();
    } catch (error) {
      this.deps.logger.error({ err: error }, 'realtime dispatcher tick failed');
      return 0;
    } finally {
      this.inFlight = false;
    }
  }
}
