import type { Logger } from './logger';

export interface ShutdownStep {
  name: string;
  run: () => Promise<void>;
}

interface ShutdownOptions {
  logger: Logger;
  timeoutMs: number;
  steps: ShutdownStep[];
}

/**
 * Render/Kubernetes send SIGTERM and expect the process to drain. We close
 * in-flight resources, then exit; if a step hangs, a hard timer forces exit so
 * the orchestrator never waits for the grace period to expire.
 */
export function registerShutdownHandlers(options: ShutdownOptions): void {
  let shuttingDown = false;

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    options.logger.info({ reason }, 'graceful shutdown started');

    const forceTimer = setTimeout(() => {
      options.logger.error(
        { timeoutMs: options.timeoutMs },
        'graceful shutdown timed out, forcing exit',
      );
      process.exit(1);
    }, options.timeoutMs);
    forceTimer.unref();

    for (const step of options.steps) {
      const startedAt = Date.now();
      try {
        await step.run();
        options.logger.info(
          { step: step.name, durationMs: Date.now() - startedAt },
          'shutdown step finished',
        );
      } catch (error) {
        options.logger.error({ err: error, step: step.name }, 'shutdown step failed');
      }
    }

    clearTimeout(forceTimer);
    options.logger.info({ reason }, 'process exiting cleanly');
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    options.logger.fatal({ err: reason }, 'unhandled promise rejection');
    void shutdown('unhandledRejection');
  });

  process.on('uncaughtException', (error) => {
    options.logger.fatal({ err: error }, 'uncaught exception');
    void shutdown('uncaughtException');
  });
}
