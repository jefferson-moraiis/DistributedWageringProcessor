# Distributed Wagering Processor

Solução do [desafio técnico da Jungle Gaming](https://github.com/junglegaming/backend-challenge): um serviço financeiro que processa transações de apostas (`BET → WIN | LOSS | REFUND | ROLLBACK`) vindas de vários provedores, por HTTP e por SQS. Ele continua correto com mensagens duplicadas, fora de ordem e processadas ao mesmo tempo por várias instâncias.

**Stack:** Bun 1.x · TypeScript strict · NestJS 11 · TypeORM · PostgreSQL 16 · SQS (MiniStack ou LocalStack) · Keycloak 26.8 (OAuth 2.0 client credentials) · Docker Compose.

Um resumo de como a correção é garantida está em [Garantias](#garantias), e a organização do código em [Estrutura](#estrutura).

## Requisitos

- [Bun](https://bun.sh) 1.x
- Docker com o plugin Compose

## Subindo tudo

```bash
bun install
docker compose up -d --build
```

Isso sobe:

- PostgreSQL 16;
- o emulador SQS (MiniStack);
- o Keycloak, com o realm `wagering` importado de `infra/keycloak/wagering-realm.json`;
- as migrations e o papel de banco restrito da aplicação;
- **3 instâncias** da aplicação atrás de um nginx em `http://localhost:3000`.

Cada instância roda HTTP, consumer SQS, publisher do outbox, worker de pendências e worker de transações travadas. A primeira subida leva cerca de um minuto (build da imagem e import do realm).

```bash
curl -s localhost:3000/health/ready
```

A documentação interativa da API (Scalar) fica em **http://localhost:3000/docs**, e o documento OpenAPI 3.1 em `/openapi.json`.

Todas as portas ficam em `127.0.0.1`: API `3000`, PostgreSQL `5432`, SQS `4566` e Keycloak `8080` (mude com `KEYCLOAK_PORT`).

O emulador padrão é o MiniStack, porque é gratuito, leve e não pede conta. Para usar o LocalStack, use a última tag community, que funciona sem token e tem publish bem mais rápido (veja o [teste de carga](#teste-de-carga)):

```bash
SQS_EMULATOR_IMAGE=localstack/localstack:4.12 docker compose up -d --build
```

## Autenticação

Os endpoints de negócio exigem um access token do Keycloak, obtido com **client credentials**. `/health/*`, `/docs` e `/openapi.json` são abertos. Os clients do realm local:

| Client | Ator | Scopes |
|---|---|---|
| `provider-a`, `provider-b` | provedor de jogos (claim `provider_id`) | `wagering:submit`, `wagering:read` |
| `wallet-platform` | back office que abre e financia wallets | `wallets:create`, `wallets:fund`, `wallets:read` |
| `finance-ops` | finanças: reconciliação e auditoria | `wallets:read`, `wallets:reconcile`, `wagering:audit` |
| `metrics-scraper` | Prometheus | `metrics:read` |

Os segredos dos clients vêm do ambiente (`PROVIDER_A_CLIENT_SECRET`, …, veja o [`.env.example`](.env.example)). Sem eles, o compose usa os padrões `local-dev-only-<client>`, que existem **só para uso local**. O Keycloak roda em modo de desenvolvimento, também só para uso local.

Obter um token (o comando imprime só o access token e lê o segredo do ambiente):

```bash
PLATFORM=$(bun scripts/token.ts wallet-platform)
PROVIDER=$(bun scripts/token.ts provider-a)
```

O mesmo pedido, sem o script (o segredo vai no header Basic, nunca na URL):

```bash
curl -s -u "provider-a:${PROVIDER_A_CLIENT_SECRET:-local-dev-only-provider-a}" \
  -d grant_type=client_credentials \
  http://127.0.0.1:8080/realms/wagering/protocol/openid-connect/token | jq -r .access_token
```

Chamadas autenticadas:

```bash
PLAYER=0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1
WALLET=$(curl -s localhost:3000/wallets -H "authorization: Bearer $PLATFORM" -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"1000.00\",\"currency\":\"BRL\"}}" | jq -r .id)

curl -s localhost:3000/wagering/transactions -H "authorization: Bearer $PROVIDER" \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:transaction-123' \
  -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"transaction-123\",\"playerId\":\"$PLAYER\",
       \"walletId\":\"$WALLET\",\"roundId\":\"round-987\",\"gameId\":\"fortune-chimp\",
       \"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"
# {"transactionId":"…","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}
```

O que cada ator pode fazer:

- um provedor só submete com o próprio `providerId` (outro dá 403 `PROVIDER_MISMATCH`);
- um provedor só lê as próprias transações (o id de outro provedor responde 404);
- provedores não leem wallets nem ledger, porque a wallet é compartilhada por todos os provedores;
- abrir uma wallet com saldo inicial positivo exige `wallets:fund`.

As respostas seguem o mesmo padrão em todos os endpoints:

- 401 com `WWW-Authenticate: Bearer`: token ausente ou inválido;
- 403: token válido sem a permissão necessária;
- 503 `AUTH_UNAVAILABLE`: as chaves do IdP não podem ser obtidas agora (pode reenviar).

A permissão exigida por cada rota está na tabela da [API](#api).

As mensagens da fila não levam token: a fila é o canal interno confiável do enunciado. O `providerId` da mensagem continua sujeito às mesmas regras de domínio.

## Desenvolvimento local

```bash
bun install
docker compose up -d postgres sqs keycloak   # só as dependências
cp .env.example .env                         # opcional: todos os valores têm default
bun run migration:run
bun run dev                                  # uma instância em :3000, com watch
```

| Comando | O que faz |
|---|---|
| `bun run typecheck` | `tsc` em modo estrito |
| `bun run test:unit` | domínio (Money, Wallet, regras, transições), política de acesso e validação de tokens, sem infraestrutura |
| `bun run test:integration` | PostgreSQL, SQS e Keycloak reais: migrations, constraints, atomicidade, inbox, outbox, retry/DLQ, queda do banco, papel restrito do banco, API HTTP, autenticação e autorização |
| `bun run test:concurrency` | processos reais: 50× a mesma aposta, 100 − 80 − 80, hot wallet, 3 instâncias, crash depois do intake, crash antes do ack, publisher morto, referências fora de ordem, restart do cluster |
| `bun run test` | as três suítes, em sequência |
| `bun run test:load` | teste de carga contra o compose (veja abaixo) |
| `bun run token <client>` | imprime um access token do Keycloak local |
| `bun run migration:run` / `migration:revert` / `migration:show` | migrations versionadas e reversíveis |

Os testes de integração e de concorrência precisam de `docker compose up -d postgres sqs keycloak`. Eles usam o banco `wagering_test`, criado pelo `infra/postgres/init.sql`, e recriam o schema pelas próprias migrations. Cada teste cria as próprias filas SQS isoladas. Os testes autenticam com um emissor de tokens de teste em processo (chaves RSA reais e JWKS por HTTP), e `test/integration/keycloak.test.ts` faz o fluxo completo contra o Keycloak real. Os logs das instâncias que os testes sobem ficam em `test/.logs/`. Para apontar os testes para outros endereços: `TEST_DATABASE_URL`, `TEST_ADMIN_DATABASE_URL`, `AWS_ENDPOINT_URL` e `KEYCLOAK_URL`.

O serviço conecta ao banco como `wagering_app`, um papel com permissões mínimas (sem DELETE, TRUNCATE nem DDL). O serviço `migrate` aplica as migrations como dono do schema e concede esse papel em seguida. No `bun run dev` local, o `.env.example` usa o usuário `postgres` por simplicidade. Para testar com o papel restrito, rode `RUNTIME_DB_PASSWORD=wagering_app bun scripts/migrate.ts grant` e troque o usuário da URL.

## API

| Método | Rota | Permissão | |
|---|---|---|---|
| `POST` | `/wallets` | `wallets:create` (+ `wallets:fund` se saldo > 0) | cria a wallet; saldo inicial > 0 vira uma transação `OPENING` + `CREDIT` no ledger |
| `GET` | `/wallets/:walletId` | `wallets:read` | saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | `wallets:read` | ledger paginado (cursor opaco e estável) |
| `POST` | `/wallets/:walletId/reconciliation` | `wallets:reconcile` | saldo materializado × saldo reconstruído pelo ledger |
| `POST` | `/wagering/transactions` | `wagering:submit` | submete BET/WIN/LOSS/REFUND/ROLLBACK (header `Idempotency-Key` obrigatório) |
| `GET` | `/wagering/transactions?requestId=` | `wagering:read` ou `wagering:audit` | o que uma requisição criou e em que status está (`PENDING` = recebida, ainda não aplicada) |
| `GET` | `/wagering/transactions/:transactionId` | `wagering:read` ou `wagering:audit` | consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | `wagering:read` ou `wagering:audit` | consulta pelo id do provedor |
| `GET` | `/health/live`, `/health/ready` | aberto | liveness e readiness (PostgreSQL e SQS) |
| `GET` | `/metrics` | `metrics:read` | Prometheus |
| `GET` | `/docs`, `/openapi.json` | aberto | referência interativa ([Scalar](https://scalar.com)) e OpenAPI 3.1 |

### Rastreio de requisições

- **`requestId`:** toda resposta tem o header `X-Request-Id`. Ele nasce no nginx (ou vem do cliente) e é a chave da observabilidade: está em todas as linhas de log da requisição, gravado na transação, em todos os eventos que ela gera e nos workers que a concluem depois.
- **`PENDING`:** pelo HTTP, a transação é gravada como `PENDING` assim que chega, antes de ser aplicada. Se o processo cair no meio, ela continua visível até ser concluída, seja por um reenvio com a mesma `Idempotency-Key`, seja pelo worker de transações travadas. Pela fila, a própria mensagem é o registro durável até o ack, e a recuperação é a redelivery.

```bash
curl -si localhost:3000/wagering/transactions -H "authorization: Bearer $PROVIDER" … | grep -i x-request-id
curl -s "localhost:3000/wagering/transactions?requestId=90c3a0af…" -H "authorization: Bearer $PROVIDER"
docker compose logs app lb | grep 90c3a0af…
```

Status HTTP:

| Status | Quando |
|---|---|
| 201 | criado |
| 200 | replay / leitura |
| 202 | pendente de referência |
| 400 | payload inválido |
| 401 | token ausente ou inválido |
| 403 | sem permissão para a operação ou o provedor |
| 404 | não encontrado |
| 409 | conflito de idempotência ou wallet duplicada |
| 422 | rejeição de negócio (+ `failureCode`) |
| 500 | `FAILED` / erro inesperado |
| 503 | falha transitória (+ `Retry-After`; pode reenviar com a mesma key) |

Códigos de `failureCode` (`src/domain/wagering/failure-code.ts`):

| Código | Quando | O que o provedor faz |
|---|---|---|
| `INSUFFICIENT_FUNDS` | débito maior que o saldo | não reenviar |
| `REVERSAL_INSUFFICIENT_FUNDS` | rollback que deixaria o saldo negativo | não reenviar |
| `BALANCE_LIMIT_EXCEEDED` | crédito que passaria do saldo máximo | não reenviar |
| `CURRENCY_MISMATCH` | moeda diferente da wallet | corrigir o payload |
| `PLAYER_WALLET_MISMATCH` | a wallet não é do `playerId` informado | corrigir o payload |
| `WALLET_NOT_FOUND` | wallet inexistente (a decisão fica gravada; reenviar a mesma key devolve a mesma rejeição) | corrigir o payload |
| `REFERENCE_NOT_FOUND` | a referência não chegou dentro do prazo de espera | corrigir o payload |
| `REFERENCE_MISMATCH` | a referência é de outro provedor, jogador, wallet, moeda ou rodada | corrigir o payload |
| `INVALID_REFERENCE_KIND` | tipo de referência não permitido (ex.: WIN referenciando outro WIN) | corrigir o payload |
| `REFERENCE_NOT_PROCESSED` | a referência foi rejeitada ou falhou | não reenviar |
| `REFERENCE_ALREADY_REVERSED` | a referência já foi estornada | não reenviar |
| `REVERSAL_AMOUNT_MISMATCH` | estorno com valor diferente da referência | corrigir o payload |
| `PROCESSING_RETRIES_EXHAUSTED` | falha de infraestrutura depois de esgotar as tentativas (status `FAILED`) | reenviar como nova transação |

Os códigos de negócio respondem 422 e a transação fica `REJECTED`; `PROCESSING_RETRIES_EXHAUSTED` é o único de infraestrutura.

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

- `AUTH_ISSUER`, `AUTH_JWKS_URI`, `AUTH_AUDIENCE`: o IdP. No compose, o issuer é o endereço público do Keycloak (`http://127.0.0.1:8080/realms/wagering`) e as chaves são buscadas pelo endereço interno (`http://keycloak:8080/...`);
- `AUTH_ALGORITHMS` (padrão `RS256`, só algoritmos assimétricos), `AUTH_PROVIDER_CLAIM` (padrão `provider_id`), `AUTH_CLOCK_TOLERANCE_SECONDS`;
- `AUTH_JWKS_TIMEOUT_MS`, `AUTH_JWKS_MAX_AGE_MS`, `AUTH_JWKS_COOLDOWN_MS`, `AUTH_JWKS_MAX_STALE_MS`: cache das chaves;
- `ENABLE_HTTP`, `ENABLE_SQS_CONSUMER`, `ENABLE_OUTBOX_PUBLISHER`, `ENABLE_PENDING_REFERENCE_WORKER`, `ENABLE_STALLED_TRANSACTION_WORKER`: papéis de cada instância;
- `SQS_MAX_ATTEMPTS`: tentativas antes da DLQ;
- `REFERENCE_RETRY_*`: backoff e TTL das referências fora de ordem;
- `STALLED_TRANSACTION_AFTER_MS`: tempo depois do qual uma transação ainda `PENDING` é retomada (padrão 30 s);
- `DB_LOCK_TIMEOUT_MS`.

A imagem lê o `tsconfig.json` em tempo de execução, porque o Bun usa a metadata de decorators para a injeção de dependências do NestJS.

## Teste de carga

```bash
docker compose up -d --build
bun run test:load        # DURATION_S=30 CONCURRENCY=32 WALLETS=200 HOT_SHARE=0.2 REPLAY_SHARE=0.1
```

Para outro alvo: `BASE_URL`, `DATABASE_URL` (para medir o outbox lag), `KEYCLOAK_URL` e `LOAD_PROVIDERS` (padrão `provider-a,provider-b`).

**Metodologia:** carga em loop fechado (N usuários virtuais, cada um com uma requisição em voo). O tráfego é 80% BET e 20% WIN, dividido entre os provedores `provider-a` e `provider-b`. Ele se distribui entre 200 wallets "frias" e **uma wallet quente**, que recebe 20% das requisições, e outros 10% são replays de requisições já enviadas. Tudo passa pelo nginx até as 3 instâncias, **com autenticação ligada**. Os tokens são obtidos antes da carga e reutilizados enquanto valem (o relatório mostra quantos foram emitidos), para que o teste meça a API e não a emissão de tokens.

**O que o script mede:**

- vazão e latência p50/p95/p99, separando wallets frias e quente;
- distribuição de status e taxa de erro;
- contenção de lock somada entre as instâncias (`wagering_lock_conflicts_total{reason="contended"}`);
- outbox lag (`published_at - occurred_at`, lido no PostgreSQL).

No final, ele reconcilia **todas** as wallets usadas e falha se alguma divergir.

### Resultados (2026-11-30, revisão `c5708c3`, autenticação ligada)

**Ambiente:**

- notebook Intel Core i5-1135G7 (4 núcleos / 8 threads), 16 GB, Ubuntu 26.04, Docker 29, Bun 1.4.5;
- tudo na mesma máquina: 3 instâncias + nginx + PostgreSQL 16 + emulador SQS + Keycloak + o próprio gerador de carga. outro stack do compose (3 apps, nginx, PostgreSQL e MiniStack) seguia em execução, ocioso, na mesma máquina;
- 32 usuários virtuais por 30 s, mix padrão, um stack novo (`down -v` e `up --build`) para cada emulador.

| | MiniStack (padrão) | LocalStack 4.12 |
|---|---|---|
| Vazão | 342 req/s (10 344 req) | 378 req/s (11 479 req) |
| Latência, todas | p50 23,4 ms · p95 471 ms · p99 1 501 ms | p50 22,0 ms · p95 578 ms · p99 1 154 ms |
| Latência, wallets frias | p50 21,4 ms · p95 51,7 ms · p99 141 ms | p50 20,1 ms · p95 42,7 ms · p99 115 ms |
| Latência, wallet quente | p50 95,1 ms · p95 1 501 ms · p99 2 391 ms | p50 82,8 ms · p95 1 141 ms · p99 1 535 ms |
| Status | 201: 9 266 · 200 (replay): 1 078 | 201: 10 343 · 200 (replay): 1 136 |
| Taxa de erro (5xx + transporte) | 0,00% | 0,00% |
| Esperas de lock (`contended`) | 2 198 | 2 527 |
| Outbox lag (`published_at − occurred_at`) | p50 1,9 s · p95 12,9 s · p99 13,5 s · 6 418 pendentes 3 s após o fim, 0 pendentes ~30 s depois | p50 201 ms · p95 697 ms · p99 1,3 s · 0 pendentes 3 s após o fim |
| Tokens emitidos | 5 em toda a execução | 5 em toda a execução |
| Invariante (reconciliação de todas as wallets) | 201/201 consistentes | 201/201 consistentes |

Na rodada com MiniStack, as métricas do cluster depois da carga não mostraram nenhum retry, `version_conflict`, `unique_race` ou `deadlock`. Na rodada com LocalStack, só a contenção de lock foi coletada.

**Análise:**

- **Correção sob carga:** nenhuma resposta 5xx, nenhuma divergência entre saldo e ledger nas 201 wallets, e os replays (~10% do tráfego) voltaram com 200.
- **A latência da carga toda é dominada pela wallet quente.** As wallets frias ficam com p95 de 43 a 52 ms. A wallet quente recebe 20% das requisições, que são serializadas pelo lock de linha: as ~6 requisições em voo nela esperam na fila do lock. É o custo esperado de garantir saldo não negativo sem lost update, e as ~2 200 a 2 500 esperas de lock medidas são exatamente essa fila. Wallets diferentes não se afetam.
- **Custo da autenticação:** a verificação de cada requisição é local (assinatura RSA com chaves em cache). Com 5 tokens emitidos para mais de 10 mil requisições, o IdP fica fora do caminho crítico.
- **Outbox lag:** com o MiniStack, o publish é limitado pelo emulador, e o backlog cresce durante a carga e drena depois, sem perda. Com o LocalStack, o mesmo código publica com p95 abaixo de 1 s e sem backlog. Em SQS real, o limite seria o da própria AWS para FIFO (com high throughput), não o do relay.
- **Limitações da medição:** gerador, banco, emulador, IdP e apps dividem os mesmos 8 threads, e cada coluna é uma única rodada (a variação entre rodadas não foi medida nesta revisão). As duas colunas foram medidas uma depois da outra, nas mesmas condições, e a diferença entre elas vem principalmente do emulador. Os números servem para comparar cenários, não como capacidade de produção, e não são comparáveis diretamente com medições de revisões sem autenticação ou com outra carga na máquina.

## Garantias

- **Idempotência:** a `Idempotency-Key` (HTTP) e o par `providerId` + `externalTransactionId` são únicos no banco. Um reenvio igual devolve o resultado gravado (200, `idempotentReplay: true`); a mesma key com payload diferente dá 409. Pela fila, o `inbox_messages` grava o recibo de cada mensagem na mesma transação da decisão.
- **Concorrência na wallet:** cada decisão trava a linha da wallet (`FOR NO KEY UPDATE`) e atualiza com checagem de versão. O saldo nunca fica negativo e não há lost update entre instâncias.
- **Ledger:** cada movimento grava uma entrada com saldo antes e depois e a versão da wallet. Ledger, inbox e rejeições são append-only, protegidos por triggers (`forbid_mutation`), e a reconciliação compara o saldo materializado com o reconstruído pelo ledger.
- **Eventos:** os eventos de integração são gravados no `outbox_messages` na mesma transação da decisão e publicados depois por um relay (`FOR UPDATE SKIP LOCKED`), então nenhum evento sai sem a decisão nem se perde depois dela.
- **Fora de ordem:** um WIN, LOSS, REFUND ou ROLLBACK cuja referência ainda não chegou fica `PENDING_REFERENCE` (HTTP 202) e é retomado por um worker com backoff até o TTL (`REFERENCE_RETRY_*`).
- **Falhas no meio:** pelo HTTP, uma transação interrompida fica `PENDING` e é concluída por um reenvio ou pelo worker de transações travadas. Pela fila, a mensagem só recebe ack depois do commit; falhas transitórias voltam para a fila, e as permanentes vão para a DLQ.
- **Banco com menor privilégio:** a aplicação conecta como `wagering_app`, sem DELETE, TRUNCATE, DDL nem permissão para desligar triggers.

## Estrutura

```
src/
  main.ts            ponto de entrada
  config.ts          variáveis de ambiente e defaults
  domain/
    money/           Money (valor inteiro em centavos, `bigint`, sem float)
    wallet/          Wallet (saldo, versão, limites)
    wagering/        WagerTransaction, regras de liquidação, códigos de falha, política de retry, eventos
    ledger/          WalletLedgerEntry
    messaging/       inbox, outbox, envelope dos eventos de integração
    shared/          erro de domínio
  application/
    wagering/        submeter, decidir, resolver referência pendente, recuperar transação travada, registrar falha
    wallets/         criar e reconciliar wallet
    auth/            Principal e política de acesso
    health/          readiness
    ports/           interfaces por assunto (repositórios, unit of work, métricas, auth, sistema)
  infrastructure/
    persistence/     TypeORM: schemas, mappers, repositórios, unit of work, migrations/, stores/ (SQL específico), papel restrito
    messaging/       cliente SQS e publisher de eventos
    workers/         relay do outbox, worker de referências pendentes, worker de transações travadas
    auth/            verificação de JWT e cache do JWKS
    observability/   logs estruturados e métricas Prometheus
    health/          indicadores de PostgreSQL e SQS
  interface/
    contracts/       zod: o mesmo parser para HTTP e SQS
    http/            common/ (request id, access log, erros), auth/ (guard), wallets/, wagering/, operations/, docs/
    sqs/             consumer, parser da mensagem, classificador retry/DLQ, gateway SQS
  app/               composition root, módulo Nest, tokens de injeção, ciclo de vida
test/
  unit/              domínio, política de acesso, validação de tokens, regressões
  integration/       PostgreSQL + SQS + Keycloak reais
  concurrency/       múltiplos processos, crashes, races
  support/           harness, spawner de instâncias, emissor de tokens de teste, proxy TCP, filas isoladas, invariante global
scripts/             migrate.ts (migrations e grant do papel restrito), token.ts, local-auth.ts, load-test.ts
infra/               nginx.conf (balanceamento das 3 instâncias), postgres/init.sql, keycloak/wagering-realm.json
```
