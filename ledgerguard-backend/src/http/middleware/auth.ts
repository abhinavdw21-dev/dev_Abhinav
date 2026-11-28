import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { verifyAccessToken, type Role } from '../../auth/tokens';
import type { AppConfig } from '../../config/env';
import { AppError } from '../../errors';
import { currentContext } from '../context';

export function createAuthMiddleware(config: AppConfig): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || !token) {
      next(AppError.unauthorized('Missing bearer token'));
      return;
    }

    try {
      const claims = verifyAccessToken(token, config);
      req.auth = claims;

      // Enrich the logging context opened by the request middleware.
      const context = currentContext();
      if (context) {
        context.tenantId = claims.tenantId;
        context.userId = claims.sub;
        context.roles = claims.roles;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireRole(...allowed: Role[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      next(AppError.unauthorized());
      return;
    }
    if (!req.auth.roles.some((role) => allowed.includes(role))) {
      next(AppError.forbidden(`Requires one of roles: ${allowed.join(', ')}`));
      return;
    }
    next();
  };
}
