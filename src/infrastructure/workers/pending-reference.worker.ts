import { type BeforeApplicationShutdown, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { WageringService } from '../../application/wagering.service';
import { AppConfig } from '../../config';
import { BackgroundLoop } from './background-loop';

const BATCH_SIZE = 50;

@Injectable()
export class PendingReferenceWorker extends BackgroundLoop implements OnApplicationBootstrap, BeforeApplicationShutdown {
  protected readonly loopName = 'pending-reference-worker';
  protected readonly idleDelayMs: number;

  constructor(
    private readonly wagering: WageringService,
    private readonly config: AppConfig,
  ) {
    super();
    this.idleDelayMs = config.workers.pendingReferenceIntervalMs;
  }

  onApplicationBootstrap(): void {
    if (this.config.workers.pendingReferenceEnabled) this.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  protected async tick(): Promise<boolean> {
    return (await this.wagering.resolveDuePendingReferences(BATCH_SIZE)) > 0;
  }
}
