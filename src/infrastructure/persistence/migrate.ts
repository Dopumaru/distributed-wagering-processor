import { MikroORM } from '@mikro-orm/postgresql';
import { AppConfig } from '../../config';
import { logger } from '../../observability/logger';
import { ormConfig } from './mikro-orm.config';

export async function migrate(databaseUrl: string, direction: 'up' | 'down'): Promise<void> {
  const orm = await MikroORM.init(ormConfig({ databaseUrl, dbPoolMax: 1, dbLockTimeoutMs: 10_000 }));
  try {
    const migrator = orm.getMigrator();
    const applied = direction === 'up' ? await migrator.up() : await migrator.down({ to: 0 });
    logger.info({ direction, migrations: applied.map((m) => m.name) }, 'migrations executadas');
  } finally {
    await orm.close();
  }
}

if (import.meta.main) {
  const direction = process.argv[2] === 'down' ? 'down' : 'up';
  await migrate(AppConfig.fromEnv().databaseUrl, direction);
}
