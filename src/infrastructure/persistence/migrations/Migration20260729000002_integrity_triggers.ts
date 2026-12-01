import { Migration } from '@mikro-orm/migrations';

/**
 * Imutabilidade garantida pelo banco (seção 5, item 9):
 * o ledger é append-only e uma transação terminal não muda mais.
 */
export class Migration20260729000002_integrity_triggers extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      CREATE FUNCTION forbid_modification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% em % não é permitido: as linhas são imutáveis', TG_OP, TG_TABLE_NAME
          USING ERRCODE = 'integrity_constraint_violation';
      END $$;

      CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION forbid_modification();
      CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
      CREATE TRIGGER wager_tx_no_delete BEFORE DELETE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION forbid_modification();
      CREATE TRIGGER wager_tx_no_truncate BEFORE TRUNCATE ON wager_transactions
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();

      CREATE FUNCTION wager_tx_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
          RAISE EXCEPTION 'a transação % está no status terminal %', OLD.id, OLD.status
            USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER wager_tx_guard_update BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wager_tx_guard_update();
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DROP TRIGGER wager_tx_guard_update ON wager_transactions;
      DROP TRIGGER wager_tx_no_truncate ON wager_transactions;
      DROP TRIGGER wager_tx_no_delete ON wager_transactions;
      DROP TRIGGER ledger_no_truncate ON wallet_ledger_entries;
      DROP TRIGGER ledger_no_update_delete ON wallet_ledger_entries;
      DROP FUNCTION wager_tx_guard_update();
      DROP FUNCTION forbid_modification();
    `);
  }
}
