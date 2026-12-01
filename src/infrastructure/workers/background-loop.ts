import { errorFields, logger } from '../../observability/logger';

export abstract class BackgroundLoop {
  protected abstract readonly loopName: string;
  protected abstract readonly idleDelayMs: number;
  private running = false;
  private loop: Promise<void> | undefined;
  private abort = new AbortController();

  protected abstract tick(signal: AbortSignal): Promise<boolean>;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    logger.info({ worker: this.loopName }, 'worker iniciado');
    while (this.running) {
      let busy = false;
      try {
        busy = await this.tick(this.abort.signal);
      } catch (error) {
        if (!this.running) break;
        logger.error({ worker: this.loopName, ...errorFields(error) }, 'falha no ciclo do worker');
      }
      if (!busy && this.running) await sleep(this.idleDelayMs, this.abort.signal);
    }
    logger.info({ worker: this.loopName }, 'worker parado');
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
