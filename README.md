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

Cada instância roda HTTP, consumer SQS, publisher do outbox, worker de pendências e worker de transações travadas.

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
| `bun run test:concurrency` | processos reais: 50× a mesma aposta, 100 − 80 − 80, hot wallet, 3 instâncias, crash depois do intake, crash antes do ack, publisher morto, referências fora de ordem, restart do cluster |
| `bun run test` | as três suítes, em sequência |
| `bun run test:load` | teste de carga contra o compose (veja abaixo) |
| `bun run migration:run` / `migration:revert` / `migration:show` | migrations versionadas e reversíveis |

O serviço conecta ao banco como `wagering_app`, um papel com permissões mínimas (sem DELETE, TRUNCATE nem DDL). O serviço `migrate` aplica as migrations como dono do schema e concede esse papel em seguida. No `bun run dev` local, o `.env.example` usa o usuário `postgres` por simplicidade. Para testar com o papel restrito, rode `RUNTIME_DB_PASSWORD=wagering_app bun scripts/migrate.ts grant` e troque o usuário da URL. Todas as portas do compose ficam em `127.0.0.1`.

Os testes de integração e de concorrência precisam de `docker compose up -d postgres sqs`. Eles usam o banco `wagering_test`, criado pelo `infra/postgres/init.sql`, e recriam o schema pelas próprias migrations. Cada teste cria as próprias filas SQS isoladas. Os logs das instâncias que os testes sobem ficam em `test/.logs/`.

## API

| Método | Rota | |
|---|---|---|
| `POST` | `/wallets` | cria a wallet; saldo inicial > 0 vira uma transação `OPENING` + `CREDIT` no ledger |
| `GET` | `/wallets/:walletId` | saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | ledger paginado (cursor opaco e estável) |
| `POST` | `/wallets/:walletId/reconciliation` | saldo materializado × saldo reconstruído pelo ledger |
| `POST` | `/wagering/transactions` | submete BET/WIN/LOSS/REFUND/ROLLBACK (header `Idempotency-Key` obrigatório) |
| `GET` | `/wagering/transactions?requestId=` | o que uma requisição criou e em que status está (`PENDING` = recebida, ainda não aplicada) |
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

### Rastreio de requisições

- **`requestId`:** toda resposta tem o header `X-Request-Id`. Ele nasce no nginx (ou vem do cliente) e é a chave da observabilidade: está em todas as linhas de log da requisição, gravado na transação, em todos os eventos que ela gera e nos workers que a concluem depois.
- **`PENDING`:** pelo HTTP, a transação é gravada como `PENDING` assim que chega, antes de ser aplicada. Se o processo cair no meio, ela continua visível até ser concluída, seja por um reenvio com a mesma `Idempotency-Key`, seja pelo worker de transações travadas. Pela fila, a própria mensagem é o registro durável até o ack, e a recuperação é a redelivery.

```bash
curl -si localhost:3000/wagering/transactions … | grep -i x-request-id   # x-request-id: 90c3a0af…
curl -s "localhost:3000/wagering/transactions?requestId=90c3a0af…"         # status, requestId, …
docker compose logs app lb | grep 90c3a0af…                                # nginx + todas as linhas da aplicação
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
  "requestId": "opcional; sem ele, vale o messageId",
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

- `ENABLE_HTTP`, `ENABLE_SQS_CONSUMER`, `ENABLE_OUTBOX_PUBLISHER`, `ENABLE_PENDING_REFERENCE_WORKER`, `ENABLE_STALLED_TRANSACTION_WORKER`: papéis de cada instância;
- `SQS_MAX_ATTEMPTS`: tentativas antes da DLQ;
- `REFERENCE_RETRY_*`: backoff e TTL das referências fora de ordem;
- `STALLED_TRANSACTION_AFTER_MS`: tempo depois do qual uma transação ainda `PENDING` é retomada (padrão 30 s);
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
- tudo na mesma máquina: 3 instâncias + nginx + PostgreSQL 16 + emulador SQS + o próprio gerador de carga, com navegador aberto;
- 32 usuários virtuais por 30 s, mix padrão.

Rodei a carga com os dois emuladores suportados, com o stack zerado (`docker compose down -v`) antes de cada rodada.

A tabela é da revisão `5fad79d`. Depois das correções da auditoria (papel restrito no banco, rejeição durável para wallet inexistente, dois eventos na abertura), rodei uma carga curta de 10 s com o MiniStack: 365 req/s, 0% de erro e 201/201 wallets consistentes.

| | MiniStack (padrão) | LocalStack 4.12 |
|---|---|---|
| Vazão | 304 req/s (9 238 req) | 313 req/s (9 440 req) |
| Latência, todas | p50 25,9 ms · p95 615 ms · p99 1 644 ms | p50 26,5 ms · p95 520 ms · p99 1 529 ms |
| Latência, wallets frias | p50 23,6 ms · p95 43,4 ms · p99 88,4 ms | p50 24,2 ms · p95 50,3 ms · p99 142 ms |
| Latência, wallet quente | p50 94,6 ms · p95 1 644 ms · p99 2 465 ms | p50 104 ms · p95 1 534 ms · p99 2 489 ms |
| Status | 201: 8 315 · 200 (replay): 923 | 201: 8 473 · 200 (replay): 967 |
| Taxa de erro (5xx + transporte) | 0,00% | 0,00% |
| Esperas de lock (`contended`) | 1 960 | 1 978 |
| Outbox lag (`published_at − occurred_at`) | p50 1,6 s · p95 12,3 s · p99 13,0 s · 5 480 pendentes 3 s após o fim | p50 219 ms · p95 690 ms · p99 1,7 s · 0 pendentes |
| Invariante (reconciliação de todas as wallets) | 201/201 consistentes | 201/201 consistentes |

**Custo do intake `PENDING`:** a versão anterior, sem intake, medida nas mesmas condições logo antes, fez 308 req/s, com p95 de 42 ms nas wallets frias, p50 de 130 ms e p95 de 1 375 ms na wallet quente. A primeira versão do intake era uma transação própria (BEGIN, SELECT, INSERT, COMMIT) e caiu para 244 req/s, por dois motivos:

- **idas e voltas:** foram reduzidas a uma, com um único `INSERT … SELECT … WHERE EXISTS … ON CONFLICT DO NOTHING` em autocommit;
- **lock:** a checagem de FK do intake (`FOR KEY SHARE` na wallet) esperava na fila do `FOR UPDATE` da wallet quente. O lock dos escritores passou a ser `FOR NO KEY UPDATE`, que continua serializando os escritores, mas não bloqueia a FK.

Com isso a vazão voltou ao nível anterior (304 contra 308 req/s), e a mediana da wallet quente melhorou (95 ms contra 130 ms). A cauda da wallet quente ficou maior: p95 de 1,6 s contra 1,4 s. Os `KEY SHARE` do intake, concorrendo com o lock dos escritores na mesma linha, criam MultiXacts.

**Análise:**

- **Correção sob carga:** nenhuma resposta 5xx, nenhuma divergência entre saldo e ledger nas 201 wallets, e os replays (~10% do tráfego) voltaram com 200.
- **A latência da carga toda é dominada pela wallet quente.** As wallets frias ficam com p95 de 43 a 50 ms. A wallet quente recebe 20% das requisições, que são serializadas pelo lock de linha: as ~6 requisições em voo nela esperam na fila do lock. É o custo esperado de garantir saldo não negativo sem lost update. As ~2 000 esperas de lock medidas são exatamente essa fila. Wallets diferentes não se afetam.
- **Outbox lag:** com o MiniStack, o publish é limitado pelo emulador. Medi ~1,1 s por `SendMessageBatch` em fila FIFO sob carga, o que dá ~120 eventos/s para as 3 instâncias juntas, contra ~550 eventos/s produzidos. O backlog cresce durante a carga e drena depois, sem perda. Paralelizar o envio por agregado piorou (o emulador satura), por isso descartei a mudança. Com o LocalStack, o mesmo código publica com p95 abaixo de 1 s e sem backlog. Em SQS real, o limite seria o da própria AWS para FIFO (com high throughput), não o do relay.
- **Limitação da medição:** gerador, banco, emulador, app e navegador dividem os mesmos 8 threads, e duas rodadas seguidas variaram ~7%. Os números servem para comparar cenários, não como capacidade de produção.

## Estrutura

```
src/
  domain/          Money, Wallet, WagerTransaction, WalletLedgerEntry, regras, eventos, inbox/outbox
  application/     use cases (um por arquivo, cada um com sua interface), ports/ por assunto, readiness, erros
  infrastructure/  TypeORM (schemas, migrations, repositórios, UoW), SQS, workers, health, logs, métricas, fault injection
  interface/
    contracts/     zod: validação, wallet, wager (mesmo parser para HTTP e SQS)
    http/          common/ (request id, access log, erros), auth/, wallets/, wagering/, operations/, docs/
                   — um controller por caso de uso, presenters separados
    sqs/           consumer, parser da mensagem, classificador retry/DLQ, gateway SQS
  app/             composition root, módulo Nest, tokens de injeção, ciclo de vida
test/
  unit/            domínio
  integration/     PostgreSQL + SQS reais
  concurrency/     múltiplos processos, crashes, races
  support/         harness, spawner de instâncias, proxy TCP, filas isoladas, invariante global
scripts/           migrations e teste de carga
infra/             nginx (balanceamento das 3 instâncias) e init do PostgreSQL
```
