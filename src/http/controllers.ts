import { MikroORM } from '@mikro-orm/postgresql';
import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { createWalletSchema, idempotencyKeySchema, parse, wagerPayloadSchema } from '../application/commands';
import { WageringService } from '../application/wagering.service';
import { WalletService } from '../application/wallet.service';
import { SqsGateway } from '../infrastructure/sqs/sqs.gateway';
import { Metrics } from '../observability/metrics';
import { Public } from './auth.guard';
import type { CorrelatedRequest } from './correlation.middleware';
import {
  ledgerEntryView,
  reconciliationView,
  submitStatus,
  submitView,
  transactionView,
  walletView,
} from './views';

const uuid = z.string().uuid();
const ledgerQuery = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller('wallets')
export class WalletsController {
  constructor(private readonly wallets: WalletService) {}

  @Post()
  async create(@Body() body: unknown, @Req() req: CorrelatedRequest) {
    return walletView(await this.wallets.create(parse(createWalletSchema, body), req.correlationId));
  }

  @Get(':walletId')
  async get(@Param('walletId') walletId: string) {
    return walletView(await this.wallets.get(parse(uuid, walletId)));
  }

  @Get(':walletId/ledger')
  async ledger(@Param('walletId') walletId: string, @Query() query: unknown) {
    const { cursor, limit } = parse(ledgerQuery, query);
    const page = await this.wallets.ledger(parse(uuid, walletId), cursor, limit);
    return { items: page.items.map(ledgerEntryView), nextCursor: page.nextCursor };
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  async reconcile(@Param('walletId') walletId: string) {
    return reconciliationView(await this.wallets.reconcile(parse(uuid, walletId)));
  }
}

@Controller()
export class WageringController {
  constructor(private readonly wagering: WageringService) {}

  @Post('wagering/transactions')
  async submit(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: CorrelatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = parse(idempotencyKeySchema, idempotencyKey);
    const payload = parse(wagerPayloadSchema, body);
    // Sem contexto de inbox, submit() sempre devolve um resultado.
    const result = (await this.wagering.submit({ ...payload, idempotencyKey: key }, { correlationId: req.correlationId }))!;
    res.status(submitStatus(result.transaction));
    return submitView(result);
  }

  @Get('wagering/transactions/:transactionId')
  async get(@Param('transactionId') transactionId: string) {
    return transactionView(await this.wagering.getTransaction(parse(uuid, transactionId)));
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async getByExternalId(@Param('providerId') providerId: string, @Param('externalTransactionId') externalId: string) {
    return transactionView(await this.wagering.getTransactionByExternalId(providerId, externalId));
  }
}

@Public()
@Controller()
export class OperationsController {
  constructor(
    private readonly orm: MikroORM,
    private readonly sqs: SqsGateway,
    private readonly metrics: Metrics,
  ) {}

  @Get('health/live')
  live() {
    return { status: 'ok' };
  }

  @Get('health/ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const [postgres, sqs] = await Promise.all([
      check(() => this.orm.em.fork().execute('SELECT 1')),
      check(() => this.sqs.ping()),
    ]);
    const ok = postgres === 'up' && sqs === 'up';
    res.status(ok ? 200 : 503);
    return { status: ok ? 'ok' : 'unavailable', checks: { postgres, sqs } };
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4')
  metricsText() {
    return this.metrics.registry.metrics();
  }
}

async function check(probe: () => Promise<unknown>, timeoutMs = 2_000): Promise<'up' | 'down'> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs));
  try {
    await Promise.race([probe(), timeout]);
    return 'up';
  } catch {
    return 'down';
  }
}
