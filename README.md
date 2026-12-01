# Distributed Wagering Processor

Serviço financeiro que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) recebidas por HTTP e por SQS. Ele continua correto quando há mensagens duplicadas, fora de ordem e várias instâncias rodando ao mesmo tempo.

- Enunciado original: [CHALLENGE.md](CHALLENGE.md)
- Decisões, trade-offs e limitações: [ARCHITECTURE.md](ARCHITECTURE.md)

**Stack:** Bun 1.2 · TypeScript strict · NestJS 11 · PostgreSQL 16 · MikroORM 6 · SQS (LocalStack) · Docker Compose

---

## Subindo tudo (3 instâncias)

```bash
docker compose up -d --build
```

Isso sobe o PostgreSQL e o LocalStack (SQS), roda as migrations e inicia **três réplicas idênticas** da aplicação nas portas `3000`, `3001` e `3002`. Cada réplica atende HTTP, consome a fila e roda os workers de outbox e de referências pendentes.

```bash
curl localhost:3000/health/ready   # {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

## Desenvolvimento local

```bash
bun install
docker compose up -d postgres localstack
bun run migrate          # aplica as migrations (bun run migrate:down reverte todas)
bun run start            # http://localhost:3000
```

## Testes

Os testes de integração e de concorrência usam **PostgreSQL e LocalStack reais** (o banco `wallet_test` é criado pelo compose), sem mocks de infraestrutura.

```bash
docker compose up -d postgres localstack

bun run test               # tudo (≈ 1 min)
bun run test:unit          # domínio puro: Money, Wallet, regras BET/WIN/LOSS/REFUND/ROLLBACK
bun run test:integration   # constraints, migrations, fluxos HTTP, SQS (inbox, retry, DLQ, shutdown), outbox
bun run test:concurrency   # 50 requisições paralelas, cenário 100/80/80, 3 processos, crash antes do ack, restart
bun run typecheck
```

Teste de carga (opcional, contra as 3 instâncias do compose):

```bash
docker compose up -d --build
bun run test:load          # LOAD_DURATION_S, LOAD_CONCURRENCY, LOAD_WALLETS, LOAD_HOT_WALLETS
```

---

## Usando a API

```bash
# criar wallet (o saldo inicial gera uma transação OPENING + crédito no ledger)
curl -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

# submeter transação (Idempotency-Key é obrigatório)
curl -X POST localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123",
       "playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<id da wallet>",
       "roundId":"round-987","gameId":"fortune-chimp","kind":"BET",
       "money":{"amount":"25.00","currency":"BRL"}}'
```

| Método | Rota | |
|---|---|---|
| `POST` | `/wallets` | cria wallet (409 se já existir para player + moeda) |
| `GET` | `/wallets/:walletId` | saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | ledger paginado, com cursor opaco e estável |
| `POST` | `/wallets/:walletId/reconciliation` | compara o saldo materializado com o saldo do ledger |
| `POST` | `/wagering/transactions` | submete transação (header `Idempotency-Key`) |
| `GET` | `/wagering/transactions/:transactionId` | consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | consulta por id do provedor |
| `GET` | `/health/live`, `/health/ready` | liveness e readiness (PostgreSQL + SQS), abertos |
| `GET` | `/metrics` | métricas Prometheus |

**Status HTTP de `POST /wagering/transactions`:**

| Status | Significado | O provedor deve |
|---|---|---|
| `200` | `PROCESSED` (`idempotentReplay` indica se é repetição) | — |
| `202` | `PENDING_REFERENCE`, aguardando a transação referenciada | consultar depois ou reenviar a mesma requisição |
| `400` | payload inválido | corrigir, nunca reenviar igual |
| `404` | wallet inexistente | corrigir |
| `409` | `IDEMPOTENCY_CONFLICT`: mesma key com outro payload | não reenviar |
| `422` | `REJECTED`/`FAILED` com `failureCode` (terminal) | decidir pelo `failureCode` |
| `503` | falha transitória (banco, lock, broker) com `Retry-After` | reenviar a **mesma** requisição (idempotente) |

### Via SQS

Fila `wager-transactions.fifo`. Use `MessageGroupId = walletId` e `MessageDeduplicationId = messageId`.

```bash
aws --endpoint-url http://localhost:4566 --region us-east-1 sqs send-message \
  --queue-url http://localhost:4566/queue/us-east-1/000000000000/wager-transactions.fifo \
  --message-group-id <walletId> --message-deduplication-id msg-123 \
  --message-body '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z",
    "data":{"providerId":"provider-a","externalTransactionId":"transaction-124","idempotencyKey":"provider-a:transaction-124",
    "playerId":"<playerId>","walletId":"<walletId>","roundId":"round-987","gameId":"fortune-chimp",
    "kind":"WIN","money":{"amount":"50.00","currency":"BRL"}}}'
```

Os eventos de integração são publicados em `wallet-events.fifo`. Mensagens inválidas ou que esgotaram as tentativas vão para `wager-transactions-dlq.fifo`, com o atributo `reason`.

---

## Configuração

| Variável | Padrão | |
|---|---|---|
| `PORT` | `3000` | |
| `DATABASE_URL` | `postgres://wallet:wallet@localhost:5432/wallet` | |
| `DB_POOL_MAX` / `DB_LOCK_TIMEOUT_MS` | `10` / `5000` | tempo máximo de espera por lock de wallet |
| `SQS_ENDPOINT` / `AWS_REGION` | `http://localhost:4566` / `us-east-1` | |
| `QUEUE_PREFIX` | vazio | isola filas (usado pelos testes) |
| `SQS_MAX_ATTEMPTS` | `5` | tentativas antes de `FAILED` + DLQ |
| `SQS_RETRY_BASE_DELAY_SECONDS` | `2` | backoff `2s · 2^(n-1)`, teto de 300s |
| `SQS_VISIBILITY_TIMEOUT_SECONDS` | `30` | |
| `REFERENCE_MAX_ATTEMPTS` / `REFERENCE_BASE_DELAY_MS` / `REFERENCE_MAX_DELAY_MS` | `8` / `2000` / `60000` | política de `PENDING_REFERENCE` (≈ 4 min no total) |
| `OUTBOX_POLL_INTERVAL_MS` / `OUTBOX_BATCH_SIZE` | `500` / `100` | |
| `CONSUMER_ENABLED`, `OUTBOX_PUBLISHER_ENABLED`, `PENDING_REFERENCE_WORKER_ENABLED` | `true` | permite separar papéis por deployment |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | tempo para concluir mensagens em andamento no SIGTERM |
| `LOG_LEVEL` | `info` | |
| `FAULT_INJECTION` | `none` | **apenas testes**: `crash-before-ack` |

## Estrutura

```
src/
  domain/            regras puras, sem framework nem ORM (Money, Wallet, WagerTransaction, ledger, inbox/outbox, eventos)
  application/       casos de uso, portas (UnitOfWork/WageringStore), validação, hash de idempotência
  infrastructure/
    persistence/     MikroORM (EntitySchema), store, unit of work, migrations com constraints e triggers
    sqs/             gateway SQS e consumidor (inbox, retry, DLQ, shutdown)
    workers/         publisher do outbox e worker de referências pendentes
  http/              controllers, filtro de erros, middleware de correlação, AuthGuard (ponto de extensão)
  observability/     logs JSON (pino + AsyncLocalStorage) e métricas Prometheus
test/
  unit/  integration/  concurrency/  load/  support/
```
