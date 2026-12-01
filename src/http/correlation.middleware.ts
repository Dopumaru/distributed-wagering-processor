import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { newId } from '../domain/ids';
import { withLogContext } from '../observability/logger';

export type CorrelatedRequest = Request & { correlationId: string };

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const header = req.header('x-correlation-id');
    const correlationId = header && header.length <= 200 ? header : newId();
    (req as CorrelatedRequest).correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);
    withLogContext({ correlationId }, next);
  }
}
