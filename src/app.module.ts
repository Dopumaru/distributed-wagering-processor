import { MikroORM } from '@mikro-orm/postgresql';
import {
  type DynamicModule,
  Inject,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { UnitOfWork } from './application/ports';
import { WageringService } from './application/wagering.service';
import { WalletService } from './application/wallet.service';
import { AppConfig } from './config';
import { AuthGuard } from './http/auth.guard';
import { OperationsController, WageringController, WalletsController } from './http/controllers';
import { CorrelationMiddleware } from './http/correlation.middleware';
import { ErrorFilter } from './http/error.filter';
import { ormConfig } from './infrastructure/persistence/mikro-orm.config';
import { MikroOrmUnitOfWork } from './infrastructure/persistence/mikro-orm.unit-of-work';
import { SqsGateway } from './infrastructure/sqs/sqs.gateway';
import { WagerTransactionConsumer } from './infrastructure/sqs/wager-transaction.consumer';
import { OutboxPublisher } from './infrastructure/workers/outbox.publisher';
import { PendingReferenceWorker } from './infrastructure/workers/pending-reference.worker';
import { Metrics } from './observability/metrics';

/** Fecha o pool de conexões por último, depois que os workers pararam em beforeApplicationShutdown. */
class OrmShutdown implements OnApplicationShutdown {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async onApplicationShutdown(): Promise<void> {
    await this.orm.close();
  }
}

@Module({})
export class AppModule implements NestModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [WalletsController, WageringController, OperationsController],
      providers: [
        { provide: AppConfig, useValue: config },
        { provide: MikroORM, useFactory: () => MikroORM.init(ormConfig(config)) },
        OrmShutdown,
        { provide: UnitOfWork, useClass: MikroOrmUnitOfWork },
        Metrics,
        WageringService,
        WalletService,
        SqsGateway,
        WagerTransactionConsumer,
        OutboxPublisher,
        PendingReferenceWorker,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }
}
