import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './config';
import { NestPinoLogger, logger } from './observability/logger';

export async function bootstrap(config: AppConfig) {
  logger.level = config.logLevel;
  const app = await NestFactory.create(AppModule.forRoot(config), { logger: new NestPinoLogger() });
  app.enableShutdownHooks(); // SIGTERM/SIGINT -> para consumidor e workers e depois fecha o pool
  await app.listen(config.port);
  return app;
}

if (import.meta.main) {
  const config = AppConfig.fromEnv();
  await bootstrap(config);
  logger.info({ port: config.port }, 'serviço de apostas ouvindo');
}
