import { Migration } from '@mikro-orm/migrations';

/**
 * Tabelas, chaves e constraints CHECK. Todo invariante que pode ser expresso de forma declarativa fica aqui:
 * unicidade, saldos não negativos, aritmética do ledger, consistência de moeda (FKs compostas) e a
 * regra "uma referência é revertida no máximo uma vez" (índice único parcial).
 */
export class Migration20260729000001_schema extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE wallets (
        id          uuid           PRIMARY KEY,
        player_id   uuid           NOT NULL,
        currency    char(3)        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        balance     numeric(20, 2) NOT NULL CHECK (balance >= 0),
        version     integer        NOT NULL CHECK (version >= 1),
        created_at  timestamptz    NOT NULL,
        updated_at  timestamptz    NOT NULL,
        CONSTRAINT wallets_player_currency_uq UNIQUE (player_id, currency),
        CONSTRAINT wallets_id_currency_uq UNIQUE (id, currency)
      );

      CREATE TABLE wager_transactions (
        id                                 uuid           PRIMARY KEY,
        provider_id                        text           NOT NULL,
        external_transaction_id            text           NOT NULL,
        idempotency_key                    text           NOT NULL,
        payload_hash                       char(64)       NOT NULL,
        correlation_id                     text           NOT NULL,
        wallet_id                          uuid           NOT NULL,
        player_id                          uuid           NOT NULL,
        round_id                           text           NOT NULL,
        game_id                            text           NOT NULL,
        kind                               text           NOT NULL
          CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount                             numeric(20, 2) NOT NULL CHECK (amount >= 0),
        currency                           char(3)        NOT NULL,
        reference_external_transaction_id  text,
        reference_transaction_id           uuid           REFERENCES wager_transactions (id),
        status                             text           NOT NULL
          CHECK (status IN ('PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code                       text,
        result_balance                     numeric(20, 2) NOT NULL CHECK (result_balance >= 0),
        reference_attempts                 integer        NOT NULL DEFAULT 0 CHECK (reference_attempts >= 0),
        next_attempt_at                    timestamptz,
        created_at                         timestamptz    NOT NULL,
        updated_at                         timestamptz    NOT NULL,
        processed_at                       timestamptz,

        CONSTRAINT wager_tx_idempotency_key_uq UNIQUE (idempotency_key),
        CONSTRAINT wager_tx_provider_external_uq UNIQUE (provider_id, external_transaction_id),
        -- FK simples: uma transação REJECTED em outra moeda ainda precisa ser gravada para auditoria.
        -- A consistência de moeda é garantida onde o dinheiro se move: na FK composta do ledger, abaixo.
        CONSTRAINT wager_tx_wallet_fk FOREIGN KEY (wallet_id) REFERENCES wallets (id) DEFERRABLE INITIALLY DEFERRED,
        CONSTRAINT wager_tx_amount_positive CHECK (kind = 'LOSS' OR amount > 0),
        CONSTRAINT wager_tx_reversal_has_reference
          CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT wager_tx_processed_reversal_resolved
          CHECK (status <> 'PROCESSED' OR kind NOT IN ('REFUND', 'ROLLBACK') OR reference_transaction_id IS NOT NULL),
        CONSTRAINT wager_tx_failure_code_iff_failed
          CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT wager_tx_terminal_has_timestamp
          CHECK ((status IN ('PROCESSED', 'REJECTED', 'FAILED')) = (processed_at IS NOT NULL)),
        CONSTRAINT wager_tx_pending_is_scheduled
          CHECK ((status = 'PENDING_REFERENCE') = (next_attempt_at IS NOT NULL))
      );

      -- Uma referência pode ser revertida (REFUND ou ROLLBACK) no máximo uma vez.
      CREATE UNIQUE INDEX wager_tx_single_reversal_uq
        ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED';

      CREATE INDEX wager_tx_pending_due_idx
        ON wager_transactions (next_attempt_at) WHERE status = 'PENDING_REFERENCE';

      CREATE INDEX wager_tx_waiting_on_idx
        ON wager_transactions (provider_id, reference_external_transaction_id) WHERE status = 'PENDING_REFERENCE';

      CREATE INDEX wager_tx_wallet_idx ON wager_transactions (wallet_id);

      CREATE TABLE wallet_ledger_entries (
        id              uuid           PRIMARY KEY,
        wallet_id       uuid           NOT NULL,
        transaction_id  uuid           NOT NULL REFERENCES wager_transactions (id) DEFERRABLE INITIALLY DEFERRED,
        wallet_version  integer        NOT NULL CHECK (wallet_version >= 1),
        direction       text           NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
        amount          numeric(20, 2) NOT NULL CHECK (amount > 0),
        currency        char(3)        NOT NULL,
        balance_before  numeric(20, 2) NOT NULL CHECK (balance_before >= 0),
        balance_after   numeric(20, 2) NOT NULL CHECK (balance_after >= 0),
        created_at      timestamptz    NOT NULL,

        CONSTRAINT ledger_wallet_currency_fk FOREIGN KEY (wallet_id, currency)
          REFERENCES wallets (id, currency) DEFERRABLE INITIALLY DEFERRED,
        -- um lançamento por transação por wallet: uma retentativa nunca debita duas vezes
        CONSTRAINT ledger_one_entry_per_transaction_uq UNIQUE (transaction_id, wallet_id),
        -- cadeia sem buracos e totalmente ordenada por wallet; também é a chave de paginação
        CONSTRAINT ledger_wallet_version_uq UNIQUE (wallet_id, wallet_version),
        CONSTRAINT ledger_arithmetic CHECK (
          balance_after = CASE direction WHEN 'CREDIT' THEN balance_before + amount ELSE balance_before - amount END
        )
      );

      CREATE TABLE inbox_messages (
        consumer_name  text        NOT NULL,
        message_id     text        NOT NULL,
        payload_hash   char(64)    NOT NULL,
        received_at    timestamptz NOT NULL,
        processed_at   timestamptz,
        PRIMARY KEY (consumer_name, message_id)
      );

      CREATE TABLE outbox_messages (
        id               uuid        PRIMARY KEY,
        aggregate_id     text        NOT NULL,
        event_type       text        NOT NULL,
        payload          jsonb       NOT NULL,
        occurred_at      timestamptz NOT NULL,
        attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at  timestamptz,
        published_at     timestamptz,
        CONSTRAINT outbox_pending_is_scheduled CHECK ((published_at IS NULL) = (next_attempt_at IS NOT NULL))
      );

      CREATE INDEX outbox_pending_idx ON outbox_messages (next_attempt_at, occurred_at) WHERE published_at IS NULL;
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DROP TABLE outbox_messages;
      DROP TABLE inbox_messages;
      DROP TABLE wallet_ledger_entries;
      DROP TABLE wager_transactions;
      DROP TABLE wallets;
    `);
  }
}
