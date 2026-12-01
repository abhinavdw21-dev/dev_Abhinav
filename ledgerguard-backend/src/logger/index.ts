import pino, { type Logger, type LoggerOptions } from 'pino';

import type { AppConfig } from '../config/env';

export type { Logger };

/**
 * LedgerGuard is zero-knowledge: encrypted payloads, tokens and keys must never
 * reach the log pipeline. These paths are censored even if a caller mistakenly
 * logs a whole request or event object.
 */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.authorization',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.secret',
  '*.privateKey',
  '*.encryptedPayload',
  '*.ciphertext',
  '*.plaintext',
];

export function createLogger(config: AppConfig, overrides: LoggerOptions = {}): Logger {
  return pino({
    level: config.logLevel,
    base: {
      service: config.serviceName,
      env: config.nodeEnv,
      pid: process.pid,
      version: process.env.npm_package_version ?? '1.0.0',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: { err: pino.stdSerializers.err },
    formatters: { level: (label) => ({ level: label }) },
    ...overrides,
  });
}

/** Used by tests and by CLI scripts that must stay quiet. */
export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}
