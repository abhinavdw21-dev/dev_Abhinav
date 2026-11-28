import type { AuthClaims } from '../auth/tokens';

declare global {
  namespace Express {
    interface Request {
      /** Correlation id from `x-request-id` (or generated). */
      requestId: string;
      /** Verified JWT claims; only present after the auth middleware ran. */
      auth?: AuthClaims;
    }
  }
}

export {};
