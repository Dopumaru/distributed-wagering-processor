import { Migrator } from '@mikro-orm/migrations';
import { type Options, defineConfig } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { Migration20260729000001_schema } from './migrations/Migration20260729000001_schema';
import { Migration20260729000002_integrity_triggers } from './migrations/Migration20260729000002_integrity_triggers';
import { allSchemas } from './records';

type PgConnection = { query: (sql: string, cb: (err: Error | null) => void) => void };

export function ormConfig(config: Pick<AppConfig, 'databaseUrl' | 'dbPoolMax' | 'dbLockTimeoutMs'>): Options {
  return defineConfig({
    clientUrl: config.databaseUrl,
    entities: allSchemas,
    extensions: [Migrator],
    forceUtcTimezone: true,
    allowGlobalContext: false,
    debug: false,
    pool: {
      min: 0,
      max: config.dbPoolMax,
      // Uma espera por lock nunca é infinita: falha como conflito de concorrência, que pode ser retentado.
      afterCreate: (conn: PgConnection, done: (err: Error | null, conn: PgConnection) => void) => {
        conn.query(`SET lock_timeout = ${Number(config.dbLockTimeoutMs)}`, (err) => done(err, conn));
      },
    },
    migrations: {
      // Lista explícita: sem busca de arquivos, funciona igual no Bun, no Docker e nos testes.
      migrationsList: [
        { name: 'Migration20260729000001_schema', class: Migration20260729000001_schema },
        { name: 'Migration20260729000002_integrity_triggers', class: Migration20260729000002_integrity_triggers },
      ],
      transactional: true,
      allOrNothing: true,
      disableForeignKeys: false,
      snapshot: false,
    },
  });
}
