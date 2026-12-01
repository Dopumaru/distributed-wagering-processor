import { IsolationLevel as OrmIsolationLevel } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { type IsolationLevel, UnitOfWork, type WageringStore } from '../../application/ports';
import { MikroOrmWageringStore } from './mikro-orm.store';
import { translatePersistenceError } from './persistence-errors';

/** Um EntityManager novo por unidade de trabalho: o identity map vive exatamente o tempo da transação SQL. */
@Injectable()
export class MikroOrmUnitOfWork extends UnitOfWork {
  constructor(private readonly orm: MikroORM) {
    super();
  }

  async run<T>(work: (store: WageringStore) => Promise<T>, isolation: IsolationLevel = 'READ_COMMITTED'): Promise<T> {
    try {
      return await this.orm.em.fork().transactional((em) => work(new MikroOrmWageringStore(em)), {
        isolationLevel:
          isolation === 'REPEATABLE_READ' ? OrmIsolationLevel.REPEATABLE_READ : OrmIsolationLevel.READ_COMMITTED,
      });
    } catch (error) {
      throw translatePersistenceError(error);
    }
  }
}
