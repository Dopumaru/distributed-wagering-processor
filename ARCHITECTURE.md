# Decisões de arquitetura

Aqui explico as escolhas que fiz, por que fiz e o que deixei de fora. A ideia que guiou tudo: **o banco é a última linha de defesa**. A aplicação aplica as regras, mas as garantias que envolvem dinheiro também estão no schema.

## Organização

```
HTTP ─┐
      ├─► WageringService.submit() ──► uma transação SQL: inbox · lock da wallet · transação · ledger · saldo · outbox
SQS ──┘          │
                 └─► processWager()  (regras da seção 7, função pura, sem I/O)

Workers: OutboxPublisher (eventos → SQS) e PendingReferenceWorker (referências fora de ordem)
```

- `domain/`: `Money`, `Wallet`, `WagerTransaction`, ledger, inbox/outbox e eventos. Não depende de NestJS nem do ORM. Construtores privados, factories (`create`, `open`) e `rehydrate`.
- `application/`: casos de uso e a porta `UnitOfWork`.
- `infrastructure/`: MikroORM, SQS e workers.
- `http/`: controllers e mapeamento de erros.

HTTP e SQS chamam **o mesmo caso de uso**. A única diferença é que o SQS também grava o inbox.

## Dinheiro

- No domínio, `Money` guarda **centavos em `bigint`**: sem ponto flutuante e sem arredondamento. Entrada com mais de 2 casas é rejeitada, não arredondada.
- No contrato é uma string com 2 casas (`"25.00"`). No banco, `NUMERIC(20,2)`, com a moeda numa coluna separada.
- Aceito `"25"` e `"25.5"` na entrada e sempre devolvo `"25.00"`. Rejeito negativos, `NaN`, `Infinity`, notação científica e string vazia.
- O modelo é multi-moeda (uma wallet por player + moeda); operações entre moedas diferentes lançam erro.

## ORM

Escolhi o **MikroORM**, com `EntitySchema` (sem decorators no domínio). Cada operação usa um `em.fork()` com `em.transactional()`: o identity map vive só durante aquela transação. O lock é feito com `LockMode.PESSIMISTIC_WRITE`. As FKs são `DEFERRABLE`, então a ordem dos inserts dentro do flush não importa.

## Concorrência

Uso **lock pessimista por wallet** (`SELECT … FOR UPDATE`) no início de cada operação.

Por que pessimista e não otimista: em cassino, várias apostas na mesma wallet ao mesmo tempo é o caso normal. Com lock otimista, a maioria das tentativas falharia e seria refeita. Com o lock, as operações da mesma wallet entram numa fila curta, e a sequência *checar idempotência → checar saldo → aplicar* nunca é interrompida no meio. Wallets diferentes não se bloqueiam, e não existe lock global.

Proteções extras:
- `lock_timeout` de 5 s, para a espera nunca ser infinita;
- retry limitado (3x) da operação inteira em caso de conflito; se esgotar, a API responde `503` com `Retry-After`;
- `CHECK (balance >= 0)` no banco.

O SQS FIFO (`MessageGroupId = walletId`) ajuda na ordem, mas **não é a garantia**: nada depende dele para estar correto.

**Trade-off:** o throughput de uma única wallet fica limitado pela duração de uma transação. Aceitei isso em troca de não haver saldo negativo nem lost update.

## Idempotência

- O header `Idempotency-Key` é a fonte da verdade. No SQS, é o campo `data.idempotencyKey`.
- `payloadHash` = SHA-256 do JSON com as chaves ordenadas, só com os campos de negócio. O `money` entra normalizado (`"10.5"` e `"10.50"` são o mesmo payload). Header, `messageId` e `occurredAt` ficam de fora.
- `UNIQUE (idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` no banco.
- **Mesma key, mesmo hash:** devolvo o resultado gravado, inclusive o saldo daquele momento, com `idempotentReplay: true`.
- **Mesma key, outro hash:** `409`, nunca replay.

## Inbox, outbox e SQS

O inbox, a transação, o ledger, o saldo e os eventos do outbox vão **na mesma transação SQL**.

- **Inbox:** `INSERT … ON CONFLICT DO NOTHING` em `(consumer_name, message_id)`. Uma mensagem repetida não insere nada e só recebe ack.
- **Outbox:** cada instância roda um publisher. Eles pegam as linhas com `FOR UPDATE SKIP LOCKED`, então dois publishers nunca pegam a mesma linha ao mesmo tempo. A entrega é *at-least-once*: se o processo morrer depois de publicar e antes de marcar como publicado, o evento sai de novo. O consumidor deduplica pelo `eventId`.
- **Trade-off:** a publicação acontece com a transação do lote aberta. Fica simples e o lote é pequeno; se o broker ficar lento, o próximo passo seria trocar por um lease (`locked_until`).

**Como o consumidor trata cada caso:**

| Situação | O que faz |
|---|---|
| Processada ou rejeitada por regra | ack depois do commit |
| Duplicata | ack |
| Conflito de idempotência ou wallet inexistente | ack + log |
| Mensagem malformada | DLQ direto |
| Outro erro (banco fora, lock) | retry com backoff (`2s · 2^(n-1)`) |
| Esgotou as tentativas | grava `FAILED` e manda para a DLQ |

No **SIGTERM**, o consumidor para de receber, espera as mensagens em andamento terminarem e devolve à fila o que passar do tempo limite.

## Regras e interpretações

| Operação | Efeito | Referência |
|---|---|---|
| `BET` | débito | — |
| `WIN` | crédito | opcional, a uma `BET` |
| `LOSS` | nenhum | opcional, a uma `BET` |
| `REFUND` | crédito | obrigatória, a uma `BET` processada |
| `ROLLBACK` | inverso da referência | obrigatória, a `BET`, `WIN` ou `REFUND` processada |

Interpretações que adotei:
1. **Uma referência só pode ser revertida uma vez, por qualquer tipo.** O enunciado diz "pelo mesmo tipo", mas permitir `REFUND` **e** `ROLLBACK` da mesma `BET` devolveria o dinheiro duas vezes. Um índice único parcial no banco garante isso.
2. A referência precisa ser do mesmo provider, player, wallet, moeda e rodada, e o valor precisa ser igual (não há reversão parcial).
3. `LOSS` pode ter valor `0.00`; os outros tipos exigem valor maior que zero.
4. Moeda diferente da wallet e player que não é dono da wallet viram **rejeições gravadas** (auditáveis). Wallet inexistente não tem como ser gravada, então vira `404` (no SQS: ack + log).

**Estados da transação:** `PENDING → PROCESSED | REJECTED | FAILED | PENDING_REFERENCE`. A partir de `PENDING_REFERENCE`, ela pode ficar aguardando de novo ou ir para um dos estados terminais. Os terminais (`PROCESSED`, `REJECTED`, `FAILED`) não mudam mais, e o banco também bloqueia essa mudança.

**Referências fora de ordem:** a transação fica `PENDING_REFERENCE` (resposta `202`). Um worker tenta de novo com backoff de 2 s, dobrando até o teto de 60 s, por 8 tentativas (cerca de 4 minutos). Escolhi esse prazo porque a reentrega do SQS costuma resolver em segundos, e 4 minutos não prende a transação por tempo demais. Quando a referência chega, as transações que esperavam por ela são reprocessadas no ciclo seguinte. Se esgotar, a transação vira `REJECTED` com `REFERENCE_NOT_FOUND`.

### Códigos de falha

| Código | Quando | O provedor deve |
|---|---|---|
| `INSUFFICIENT_FUNDS` | aposta maior que o saldo | não reenviar |
| `REVERSAL_INSUFFICIENT_FUNDS` | reversão deixaria o saldo negativo | tratar manualmente |
| `CURRENCY_MISMATCH` | moeda diferente da wallet | corrigir o payload |
| `WALLET_PLAYER_MISMATCH` | player não é dono da wallet | corrigir o payload |
| `REFERENCE_NOT_FOUND` | referência não chegou no prazo | enviar a referência e depois a reversão com novo id |
| `REFERENCE_NOT_PROCESSED` | referência rejeitada ou com falha | não reenviar |
| `REFERENCE_MISMATCH` | referência de outro player, wallet, moeda ou rodada | corrigir |
| `REFERENCE_KIND_NOT_ALLOWED` | ex.: `REFUND` de `WIN` | corrigir |
| `REFERENCE_AMOUNT_MISMATCH` | valor diferente da referência | corrigir |
| `REFERENCE_ALREADY_REVERSED` | referência já revertida | não reenviar |
| `PROCESSING_FAILED` | falha de infraestrutura após as tentativas | investigar |

## O que o banco garante

- `CHECK (balance >= 0)` e uma wallet por player + moeda.
- `UNIQUE` na idempotency key e em `(provider_id, external_transaction_id)`.
- No ledger: `CHECK (balance_after = balance_before ± amount)`, no máximo um lançamento por transação por wallet, e FK composta `(wallet_id, currency)` para o lançamento estar sempre na moeda da wallet.
- Índice único parcial: uma reversão processada por referência.
- Triggers de imutabilidade: o ledger é append-only (sem `UPDATE`, `DELETE` ou `TRUNCATE`) e transação terminal não muda.

A reconciliação (`POST /wallets/:id/reconciliation`) lê o saldo e soma o ledger no mesmo snapshot. Divergências **não são corrigidas**: vão para o log, para uma métrica e para a resposta.

## Observabilidade

- Logs em JSON (pino), com `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId` propagados automaticamente via `AsyncLocalStorage`. Nenhum valor monetário vai para o log.
- Métricas Prometheus em `/metrics`: transações por status, duplicatas, retries, DLQ, conflitos de lock, lag do outbox e latência.
- `/health/live` e `/health/ready` (PostgreSQL + SQS), abertos.

## Autenticação

Não implementei: ela não pontua e competiria com o que pontua. Deixei o `AuthGuard` como ponto de extensão. O desenho que eu seguiria:
1. Keycloak ou Zitadel no compose, com um cliente OAuth2 por provedor.
2. O guard valida o JWT pelo JWKS do IdP e descobre qual é o provedor.
3. Se o `providerId` do body for diferente do provedor autenticado, a resposta é `403`.

## Testes

Todos usam **PostgreSQL e LocalStack reais**. Quando preciso simular uma falha, troco só o serviço naquele ponto (ex.: "falhe 2 vezes").

- **Unidade:** `Money`, `Wallet` e as regras de cada tipo de operação.
- **Integração:** constraints e migrations, fluxos HTTP, inbox, retry e DLQ, outbox com dois publishers, atomicidade, shutdown.
- **Concorrência:**
  - 50 apostas iguais em paralelo;
  - o cenário 100/80/80;
  - 3 processos reais ao mesmo tempo;
  - processo morto entre o commit e o ack;
  - reinício no meio de uma rajada de mensagens.

Todo teste termina conferindo que o saldo da wallet é igual ao saldo reconstruído pelo ledger.

Teste de carga (`bun run test:load`, 3 instâncias, notebook, 20 s, 50 clientes): cerca de **390 req/s**, p99 de 457 ms, 0 erros, 100/100 wallets consistentes. A primeira versão publicava o outbox uma mensagem por vez e acumulou 38 s de atraso; com envio em lote de 10, caiu para 0,6 s.

## Limitações

- O throughput por wallet é limitado pelo lock (escolha consciente).
- As filas são criadas pela aplicação ao subir. Em produção, isso ficaria na infraestrutura.
- Inbox e outbox crescem sem limite; falta um job de limpeza.
- Reprocessar da DLQ uma mensagem que virou `FAILED` devolve `FAILED`. Para tentar de novo, é preciso um novo id.
- O LocalStack está fixado na versão 3.8.1, porque as imagens mais novas pedem token.
