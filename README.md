# Distributed Wagering Processor

Solução do [desafio técnico da Jungle Gaming](https://github.com/junglegaming/backend-challenge): um serviço financeiro que processa transações de apostas (`BET → WIN | LOSS | REFUND | ROLLBACK`) vindas de vários provedores, por HTTP e por SQS. Ele continua correto com mensagens duplicadas, fora de ordem e processadas ao mesmo tempo por várias instâncias.

**Stack:** Bun 1.x · TypeScript strict · NestJS 11 · TypeORM · PostgreSQL 16 · SQS (MiniStack ou LocalStack) · Docker Compose.

## Requisitos

- [Bun](https://bun.sh) 1.x
- Docker com o plugin Compose

## Subindo tudo

```bash
docker compose up -d --build
```

Isso sobe:

- PostgreSQL 16;
- o emulador SQS (MiniStack);
- as migrations;
- **3 instâncias** da aplicação atrás de um nginx em `http://localhost:3000`.

Cada instância roda HTTP, consumer SQS, publisher do outbox e worker de pendências.

```bash
curl -s localhost:3000/health/ready
```

A documentação interativa da API (Scalar) fica em **http://localhost:3000/docs**.

O emulador padrão é o MiniStack, porque é gratuito, leve e não pede conta. Para usar o LocalStack, use a última tag community, que funciona sem token e tem publish bem mais rápido (veja o [teste de carga](#teste-de-carga)). As suítes de teste passam com os dois.

```bash
SQS_EMULATOR_IMAGE=localstack/localstack:4.12 docker compose up -d --build
```

## Desenvolvimento local

```bash
bun install
docker compose up -d postgres sqs     # só as dependências
cp .env.example .env                  # opcional: todos os valores têm default
bun run migration:run
bun run dev                           # uma instância em :3000, com watch
```

| Comando | O que faz |
|---|---|
| `bun run typecheck` | `tsc` em modo estrito |
| `bun run test:unit` | domínio (Money, Wallet, regras, transições), sem infraestrutura |
| `bun run test:integration` | PostgreSQL e SQS reais: migrations, constraints, atomicidade, inbox, outbox, retry/DLQ, queda do banco, API HTTP |
| `bun run test:concurrency` | processos reais: 50× a mesma aposta, 100 − 80 − 80, hot wallet, 3 instâncias, crash antes do ack, publisher morto, referências fora de ordem, restart do cluster |
| `bun run test` | as três suítes, em sequência |
| `bun run test:load` | teste de carga contra o compose (veja abaixo) |
| `bun run migration:run` / `migration:revert` / `migration:show` | migrations versionadas e reversíveis |

Os testes de integração e de concorrência precisam de `docker compose up -d postgres sqs`. Eles usam o banco `wagering_test`, criado pelo `infra/postgres/init.sql`, e recriam o schema pelas próprias migrations. Cada teste cria as próprias filas SQS isoladas. Os logs das instâncias que os testes sobem ficam em `test/.logs/`.

## API

| Método | Rota | |
|---|---|---|
| `POST` | `/wallets` | cria a wallet; saldo inicial > 0 vira uma transação `OPENING` + `CREDIT` no ledger |
| `GET` | `/wallets/:walletId` | saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | ledger paginado (cursor opaco e estável) |
| `POST` | `/wallets/:walletId/reconciliation` | saldo materializado × saldo reconstruído pelo ledger |
| `POST` | `/wagering/transactions` | submete BET/WIN/LOSS/REFUND/ROLLBACK (header `Idempotency-Key` obrigatório) |
| `GET` | `/wagering/transactions/:transactionId` | consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | consulta pelo id do provedor |
| `GET` | `/health/live`, `/health/ready` | liveness e readiness (PostgreSQL e SQS) |
| `GET` | `/metrics` | Prometheus |
| `GET` | `/docs` | referência interativa da API ([Scalar](https://scalar.com)), com "try it" |
| `GET` | `/openapi.json` | documento OpenAPI 3.1 |

```bash
PLAYER=0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1
WALLET=$(curl -s localhost:3000/wallets -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"1000.00\",\"currency\":\"BRL\"}}" | jq -r .id)

curl -s localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:transaction-123' \
  -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"transaction-123\",\"playerId\":\"$PLAYER\",
       \"walletId\":\"$WALLET\",\"roundId\":\"round-987\",\"gameId\":\"fortune-chimp\",
       \"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"
# {"transactionId":"…","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}
```

Status HTTP:

| Status | Quando |
|---|---|
| 201 | criado |
| 200 | replay / leitura |
| 202 | pendente de referência |
| 400 | payload inválido |
| 404 | não encontrado |
| 409 | conflito de idempotência ou wallet duplicada |
| 422 | rejeição de negócio (+ `failureCode`) |
| 500 | `FAILED` / erro inesperado |
| 503 | falha transitória (+ `Retry-After`; pode reenviar com a mesma key) |

### SQS

Publique em `wager-transactions.fifo` com `MessageGroupId = walletId`:

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a", "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "…", "walletId": "…", "roundId": "round-987", "gameId": "fortune-chimp",
    "kind": "BET", "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

As mensagens que não podem ser processadas vão para `wager-transactions-dlq.fifo` com o atributo `reason`. Os eventos de integração (outbox) são publicados em `wagering-events.fifo`.

## Configuração

Todas as variáveis têm default (`src/config.ts`), e o [`.env.example`](.env.example) lista as principais. Variáveis úteis:

- `ENABLE_HTTP`, `ENABLE_SQS_CONSUMER`, `ENABLE_OUTBOX_PUBLISHER`, `ENABLE_PENDING_REFERENCE_WORKER`: papéis de cada instância;
- `SQS_MAX_ATTEMPTS`: tentativas antes da DLQ;
- `REFERENCE_RETRY_*`: backoff e TTL das referências fora de ordem;
- `DB_LOCK_TIMEOUT_MS`.

## Teste de carga

```bash
docker compose up -d --build
bun run test:load        # DURATION_S=30 CONCURRENCY=32 WALLETS=200 HOT_SHARE=0.2 REPLAY_SHARE=0.1
```

**Metodologia:** carga em loop fechado (N usuários virtuais, cada um com uma requisição em voo). O tráfego é 80% BET e 20% WIN, distribuído entre 200 wallets "frias" e **uma wallet quente**, que recebe 20% das requisições. Outros 10% são replays de requisições já enviadas. Tudo passa pelo nginx até as 3 instâncias.

**O que o script mede:**

- vazão e latência p50/p95/p99;
- distribuição de status e taxa de erro;
- contenção de lock somada entre as instâncias (`wagering_lock_conflicts_total{reason="contended"}`);
- outbox lag (`published_at - occurred_at`, lido no PostgreSQL).

No final, ele reconcilia **todas** as wallets usadas e falha se alguma divergir.

### Resultados (2026-11-29)

**Ambiente:**

- notebook Intel Core i5-1135G7 (4 núcleos / 8 threads), 16 GB, Ubuntu 26.04, Docker 29;
- tudo na mesma máquina: 3 instâncias + nginx + PostgreSQL 16 + emulador SQS + o próprio gerador de carga;
- 32 usuários virtuais por 30 s, mix padrão.

Rodei a carga com os dois emuladores suportados, com o stack zerado (`docker compose down -v`) antes de cada rodada.

| | MiniStack (padrão) | LocalStack 4.12 |
|---|---|---|
| Vazão | 363 req/s (11 070 req) | 440 req/s (13 343 req) |
| Latência, todas | p50 17,5 ms · p95 721 ms · p99 1 167 ms | p50 14,0 ms · p95 611 ms · p99 968 ms |
| Latência, wallets frias | p50 15,9 ms · p95 30,6 ms · p99 92,9 ms | p50 12,6 ms · p95 24,7 ms · p99 58,3 ms |
| Latência, wallet quente | p50 99,9 ms · p95 1 173 ms · p99 1 555 ms | p50 78,8 ms · p95 968 ms · p99 1 162 ms |
| Status | 201: 9 957 · 200 (replay): 1 113 | 201: 12 021 · 200 (replay): 1 322 |
| Taxa de erro (5xx + transporte) | 0,00% | 0,00% |
| Esperas de lock (`contended`) | 2 311 | 2 810 |
| Outbox lag (`published_at − occurred_at`) | p50 1,5 s · p95 15,5 s · p99 16,4 s · 8 236 pendentes 3 s após o fim | p50 191 ms · p95 743 ms · p99 1,1 s · 0 pendentes |
| Invariante (reconciliação de todas as wallets) | 201/201 consistentes | 201/201 consistentes |

**Análise:**

- **Correção sob carga:** nenhuma resposta 5xx, nenhuma divergência entre saldo e ledger nas 201 wallets, e os replays (~10% do tráfego) voltaram com 200.
- **A latência da carga toda é dominada pela wallet quente.** As wallets frias ficam com p95 de 25 a 30 ms. A wallet quente recebe 20% das requisições, que são serializadas pelo lock de linha: ela processa cerca de 70 a 90 transações por segundo, e as outras ~6 requisições em voo esperam na fila do lock (p95 perto de 1 s). É o custo esperado de garantir saldo não negativo sem lost update. As ~2 500 esperas de lock medidas são exatamente essa fila. Wallets diferentes não se afetam.
- **Outbox lag:** com o MiniStack, o publish é limitado pelo emulador. Medi ~1,1 s por `SendMessageBatch` em fila FIFO sob carga, o que dá ~120 eventos/s para as 3 instâncias juntas, contra ~800 eventos/s produzidos. O backlog cresce durante a carga e drena depois, sem perda. Paralelizar o envio por agregado piorou (o emulador satura), por isso descartei a mudança. Com o LocalStack, o mesmo código publica com p95 abaixo de 1 s e sem backlog. Em SQS real, o limite seria o da própria AWS para FIFO (com high throughput), não o do relay.
- **Limitação da medição:** gerador, banco, emulador e app dividem os mesmos 8 threads. Os números servem para comparar cenários, não como capacidade de produção.

## Estrutura

```
src/
  domain/          Money, Wallet, WagerTransaction, WalletLedgerEntry, regras, eventos, inbox/outbox
  application/     use cases, portas, erros, hash canônico
  infrastructure/  TypeORM (schemas, migrations, repositórios, UoW), SQS, workers, logs, métricas
  interface/       controllers HTTP, contratos zod, consumer SQS, guard de autenticação
  app/             composition root e módulo Nest
test/
  unit/            domínio
  integration/     PostgreSQL + SQS reais
  concurrency/     múltiplos processos, crashes, races
  support/         harness, spawner de instâncias, proxy TCP, filas isoladas, invariante global
scripts/           migrations e teste de carga
infra/             nginx (balanceamento das 3 instâncias) e init do PostgreSQL
```
