# BE-09 — Idempotência financeira e recuperação de pagamentos

Implementação e ensaios de 23/12/2026. Ambiente local de desenvolvimento e teste. **Produção bloqueada.** A FE-03.2 ainda precisa integrar o contrato abaixo.

## Problema e garantias

A [BE-07](BE-07-server-side-pricing.md) tornou o catálogo a autoridade de preços e a [BE-08](BE-08-payment-verification.md) vinculou cada pedido ao pagamento verificado. O controller ainda gerava um UUID por POST e derivava dele a chave Stripe. No diagnóstico, dois envios simultâneos e um reenvio com a mesma referência produziram três checkouts e chaves distintas em simulação. Isso demonstrou risco de múltiplas intenções, sem evidência de cobranças duplicadas ocorridas.

O servidor agora reserva uma tentativa por proprietário e referência, mantém um snapshot financeiro imutável e permite recuperar o resultado após a perda do HTTP ou do processo. A unicidade de checkout e intenção protege identificadores. A revisão e o estado controlam os efeitos dos webhooks. A referência distingue compras independentes com o mesmo conteúdo.

Não existe transação distribuída entre MongoDB, PostgreSQL e Stripe. Um timeout não comprova falha. O sistema restringe reenvios à operação original e retém casos inconclusivos para revisão.

## Persistência e concorrência

1. Cookie HttpOnly, HS256, jti, existência da conta, origem e CSRF permanecem em vigor. A conta atual no PostgreSQL determina os privilégios administrativos. A identidade do proprietário vem da sessão. Nenhuma rota financeira aceita Authorization.
2. A API valida `Idempotency-Key` e o carrinho. `parseCart` exige 1 a 1.000 produtos distintos, IDs inteiros de 1 a 2.147.483.647, quantidades inteiras positivas e até 99.999.999 unidades. O fingerprint é o SHA-256 em hexadecimal de JSON UTF-8 sem espaços, versão 1, com `products` ordenados numericamente por ID e propriedades `id` e `quantity` nessa ordem. Exemplo canônico `{"version":1,"products":[{"id":7,"quantity":2}]}`.
3. A busca por `user.id` e `attempt.id` precede a precificação. A API só calcula uma nova cotação quando a reserva ainda não existe. Campos externos de preço, moeda, privilégios e metadados ficam fora do cálculo e do hash. Um hash igual recupera o snapshot mesmo após mudança ou remoção do produto. Um hash diferente com a mesma referência causa conflito.
4. A inserção inclui proprietário, UUID do checkout, tentativa, snapshot v1, pagamento e recuperação. Uma corrida inicial pode consultar o catálogo em paralelo. Apenas a inserção vencedora estabelece o preço. O perdedor relê a reserva em conflito específico do índice composto. Outros conflitos falham de forma segura. O total permanece em centavos de BRL, calculado com BigInt, de 50 a 99.999.999.
5. `attempt` é imutável. Contém UUID, hash, versões de fingerprint e parâmetros Stripe, chave `checkout-<checkoutId>` e um resumo SHA-256 do contexto da credencial e versão de API. Mudança de contexto impede recriação automática e exige verificação operacional. A aplicação não persiste o client secret, as credenciais nem o corpo bruto de eventos.
6. O MongoDB usa escritas com `w: "majority"` e journal. A [atomicidade de cada documento](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) permite reservar um lease por atualização condicional. Cada aquisição gera token aleatório, incrementa geração e revisão e expira em 30 segundos. O filtro compara o horário do MongoDB com o processo e admite desvio de até 5 segundos. O próximo processamento precisa estar vencido. As escritas do executor verificam documento, proprietário, checkout, vínculo, estado, revisão, token, geração e validade no banco. Um webhook pode antecipar uma transição válida e invalidar a revisão do worker.
7. Antes de cada POST Stripe a API persiste `creating` e o contador de envios. `firstDispatchAt` só pode ser definido uma vez, no primeiro envio. O adaptador de criação confere o lease e a revisão novamente no transporte HTTP. Há uma única saída de rede por envio contabilizado. Mesmo a repetição interna por socket fechado do [stripe-node](https://github.com/stripe/stripe-node#network-retries) deve passar por nova autorização persistente.
8. O vínculo só pode preencher um ID ausente. A resposta inicial exige intenção de teste compatível, valor recebido zero, `requires_payment_method` e segredo compatível. O fluxo de recuperação vincula em `associated` e consulta o estado atual na Stripe. A confirmação da BE-08 grava o valor recebido, data e `Pedido Realizado` no mesmo documento. Nenhuma reentrega volta a definir o status operacional de um pedido confirmado.

### Índices

Executar `node scripts/paymentIndexes.js` explicitamente após conferir os tipos e a ausência de duplicidades. A criação automática permanece desligada. MongoDB rejeita conflitos de unicidade. A API verifica os três índices únicos antes de operar. Não remover índices anteriores nem criar TTL para apagar tentativas. [Índices únicos parciais](https://www.mongodb.com/docs/manual/core/index-partial/).

| Coleção e índice | Definição e uso |
| --- | --- |
| orders.unique_checkout | checkoutId único quando string, preservado |
| orders.unique_payment_intent | payment.paymentIntentId único quando string, preservado |
| orders.unique_owner_checkout_attempt | user.id e attempt.id únicos em conjunto quando attempt.id é string |
| orders.payment_recovery_due | payment.financialStatus e recovery.nextRetryAt crescentes |
| orders.owner_checkout_history | user.id crescente, createdAt e _id decrescentes |
| payment_events._id_ | ID evt_ da Stripe como chave primária |
| payment_events.pending_payment_events | status e nextRetryAt crescentes |

Os seis pedidos sem checkout, snapshot ou pagamento continuam históricos. Nenhuma confirmação retroativa, migration SQL ou alteração de dados históricos. MongoDB standalone não oferece redundância entre máquinas.

## Integração Stripe e recuperação

O SDK instalado é stripe-node 23.1.0, API padrão 2026-10-28.endive, timeout de 5 segundos. O endpoint é `POST /v1/payment_intents`. A versão 1 dos parâmetros reconstrói apenas `amount`, `currency`, `automatic_payment_methods.enabled=true` e `metadata.userId` e `metadata.checkoutId` a partir do documento original. A referência enviada pelo navegador nunca substitui a chave interna. Nenhuma operação de recuperação confirma, cobra, cancela ou estorna automaticamente na Stripe.

A [idempotência v1](https://docs.stripe.com/api/idempotent_requests?lang=node) pode repetir o corpo e o código de erro da execução inicial, inclusive 500. Validação prévia ou conflito simultâneo podem não salvar resultado. A chave pode desaparecer depois de 24 horas. [Falhas de conexão e erros indeterminados](https://docs.stripe.com/error-low-level) exigem preservar a chave e os parâmetros.

- Com ID vinculado, usar [retrieve](https://docs.stripe.com/api/payment_intents/retrieve?lang=node). Nunca criar outra intenção para consultar o estado ou obter o segredo.
- Sem vínculo após envio, buscar [eventos de criação](https://docs.stripe.com/api/events/list?lang=node) no período da tentativa. O histórico da API é limitado a 30 dias. Uma página incompleta de 100 eventos, vários candidatos, chave ausente em candidato ou divergência exigem revisão. Metadata apenas ajuda a localizar. Uma [busca por metadata](https://docs.stripe.com/api/payment_intents/search?lang=node) pode atrasar e um resultado vazio não prova inexistência.
- O vínculo por evidência exige evento de criação de teste com a chave original em `request.idempotency_key`, objeto compatível e consulta direta do mesmo ID. A confirmação continua exigindo snapshot íntegro, proprietário existente, checkout, modo, moeda, total, `succeeded` e `amount_received` integral.
- Sem evidência conclusiva, o único POST admissível é a repetição idempotente da mesma operação dentro de 23 horas desde o primeiro envio. O limite inclui margem de 12 segundos no fim da janela e do lease, com no máximo três envios totais. A permissão decorre da chave ainda protegida e do contexto original. Nunca trocar a chave para contornar um erro. Em erro de servidor registrado, indicação de não repetir, rejeição permanente, expiração ou limite esgotado, avançar apenas por evidência verificável ou revisão humana.
- O lease vencido habilita recuperação. Ele não estabelece que a Stripe falhou. Mesmo uma pausa longa antes do transporte exige nova verificação. Uma vez entregue à rede, o envio pode ter resultado desconhecido. Manter NTP ativo.

### Estados financeiros

| Estado | Significado e próximo passo |
| --- | --- |
| reserved | Snapshot persistido, elegível ao primeiro envio |
| creating | Envio registrado, aguardar ou recuperar após expiração do lease |
| initiated | Compatibilidade BE-08, investigar sem inferir autorização para nova criação |
| association_uncertain | Resultado desconhecido, recuperar a mesma operação |
| associated | Vínculo recuperado, consulta atual pendente |
| awaiting_payment | Aguardando pagamento ou ação, verificar elegibilidade antes de exibir Elements |
| attempt_failed | Rejeição da tentativa com possível continuidade da mesma intenção |
| processing | Aguardar confirmação, sem nova submissão |
| confirmed | Recebimento integral confirmado, pedido liberado uma vez |
| canceled | Cancelamento financeiro confirmado, sem liberação |
| inconsistent | Divergência de vínculo, valores, ambiente ou proprietário, revisar |
| reconciliation_required | Recuperação automática suspensa, verificar evidências antes de prosseguir |

A confirmação é terminal. Uma intenção vinculada que esgotou as tentativas de consulta pode receber prova tardia de sucesso ou cancelamento. A elegibilidade do segredo é independente do rótulo local. Captura pendente, intenção paga, cancelada, em processamento ou desconhecida ficam bloqueadas.

### Webhooks e worker

`POST /webhooks/stripe` preserva o corpo bruto antes dos parsers, valida a assinatura e limita timestamps passados e futuros a 300 segundos. Aceita `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed` e `payment_intent.canceled`. Um evento antigo de falha não confirma um sucesso por conta própria. A reconciliação independente pode consultar o estado atual. [Webhooks Stripe](https://docs.stripe.com/webhooks).

Assinatura ou evento inválido recebe 400, tamanho excessivo recebe 413. Evento ignorado, efeito persistido ou repetição segura recebe 200. Falhas recuperáveis, inclusive webhook antecipado, tentam persistir apenas ID do evento, tipo e ID da intenção com controle de processamento em `payment_events`. A resposta 503 solicita também a reentrega. Sem escrita durável nunca reconhecer sucesso. O worker recupera o evento pela API oficial, confere a identidade e consulta a intenção vinculada. Estados da fila são `pending`, `done` e `review`. A CLI local não substitui a fila.

Executar um worker supervisionado por ambiente. Um ciclo usa até 25 itens, até 12 eventos e três tarefas simultâneas, com 60 s entre ciclos. As instâncias coordenam cada item no MongoDB. O teto global de chamadas depende do número de processos. Erros geram backoff inicial de 30 s, exponencial com variação de até 25%, teto local de 1 h e respeito ao Retry-After do provedor nos envios. Oito falhas consecutivas exigem revisão. Consultas bem-sucedidas em processing são reagendadas em 1 minuto e demais pendências vinculadas em 15 minutos. Repetição de POST do navegador não ultrapassa o agendamento ou o lease.

```powershell
node scripts/reconcilePayment.js --inspect
node scripts/paymentRecoveryWorker.js --once
node scripts/paymentRecoveryWorker.js
node scripts/reconcilePayment.js "UUID_DO_CHECKOUT"
```

Somente `--inspect` faz inventário sem escrita, com contagens e até 25 referências de checkout. O modo individual pode retomar reserva ou reenvio protegido, verificar uma intenção conhecida ou reexaminar evidência tardia de criação em casos inconclusivos. A revisão de um checkout já em quarentena nunca envia outro POST Stripe. Investigar no Dashboard de teste os IDs e horários, comparar a chave da criação, conta, modo, metadata, valor e moeda. Havendo ambiguidade, manter bloqueado e solicitar revisão humana. Não registrar corpo, assinatura, segredo, cookies ou credenciais. Nenhum worker é iniciado automaticamente com o servidor.

## Contrato da FE-03.2

Todas as respostas financeiras usam `Cache-Control: no-store`. Usar Axios com `withCredentials: true`, sem Bearer. O preflight aceita somente origens configuradas, credenciais e os headers `Content-Type`, `X-CSRF-Token` e `Idempotency-Key`. O navegador pode ler `Retry-After`. Em escritas, enviar origem confiável, cookies de sessão e CSRF e token da sessão atual obtido em `GET /sessions/csrf`. Após login ou troca de sessão, atualizar o contexto CSRF. Verificar `GET /sessions/me` antes de retomar o estado local.

### Iniciar ou repetir

Gerar uma única referência UUID v4 canônica minúscula com 36 caracteres antes do primeiro envio. Persistir referência e linhas originais por proprietário, coordenar abas e reutilizar após timeout, reload ou login da mesma conta. A referência não expira enquanto houver documento financeiro. A janela Stripe limita reenvios externos. A referência e o ID do checkout não concedem autorização.

```http
POST /create-payment-intent
Content-Type: application/json
X-CSRF-Token: <token>
Idempotency-Key: 0d1846cd-9d87-47df-bb87-51d82d97f4ae

{"products":[{"id":7,"quantity":2}]}
```

Exemplo de criação 200, supondo preço oficial de 1299 centavos.

```json
{
  "checkoutId": "71652480-a15c-48ee-916a-9049de089545",
  "attemptId": "0d1846cd-9d87-47df-bb87-51d82d97f4ae",
  "financialStatus": "awaiting_payment",
  "amountCents": 2598,
  "currency": "brl",
  "orderId": null,
  "replayed": false,
  "clientSecret": "<somente para o comprador autorizado>"
}
```

Repetição legítima devolve a mesma identidade e os valores congelados, `replayed: true`, estado atual e nenhum segredo. Tratar `clientSecret` como opcional mesmo em 200. Em concorrência outro executor pode concluir o vínculo. O antigo `dpmCheckerLink` saiu do contrato.

HTTP 202 mantém os campos de resumo, sem segredo, com `Retry-After: 3`. Em reserva, criação ou associação em curso, `code` vale `CHECKOUT_IN_PROGRESS`. Para `association_uncertain` vale `PAYMENT_RESULT_UNKNOWN`. O estado `processing` já tem vínculo e pode retornar 200. O status HTTP sozinho não autoriza entrega.

| HTTP | Condição e tratamento |
| --- | --- |
| 400 | Referência inválida ou ausente (`INVALID_IDEMPOTENCY_KEY`), carrinho ou página inválidos. Corrigir a entrada. |
| 401 / 403 | Reautenticar ou restabelecer origem e CSRF. Revalidar a identidade, sem reenvio financeiro cego. |
| 404 | Checkout ausente, ID inválido ou outro proprietário. Mesmo isolamento para administradores. |
| 409 | `IDEMPOTENCY_CONFLICT` para referência já usada com payload incompatível. `REVIEW_REQUIRED` para revisão ou inconsistência no POST de criação. `PAYMENT_NOT_RESUMABLE` se o segredo estiver bloqueado. |
| 410 | `POST /order` permanece descontinuado. |
| 413 | Corpo excessivo. |
| 429 | `RATE_LIMITED` com Retry-After. Limites por conta e instância em 60 s, 30 criações/reenvios, 90 leituras individuais, 20 listagens e 6 pedidos de segredo. |
| 500 / 503 | Erro interno de acesso ou catálogo, indisponibilidade de dependência ou persistência incerta. Consultar pela referência antes de continuar. |

### Consultar e retomar

- `GET /checkouts/:checkoutId` exige conta atual e proprietário. `GET /checkouts/by-attempt` exige adicionalmente `Idempotency-Key` e recupera o mesmo formato sem depender do checkoutId recebido. Os GETs não criam nem confirmam pagamentos. Um 404 logo após perda da resposta pode anteceder a primeira reserva. Repetir somente a mesma referência com o payload original.
- `GET /checkouts?scope=pending&limit=20` retorna `{items, nextCursor}` com resumos, `createdAt`, sem produtos e sem segredos. Inclui casos em revisão. `scope=recent` inclui também confirmados e cancelados, do mais recente ao mais antigo. Usar limite de 1 a 20 e repassar `cursor` devolvido em `nextCursor` até receber null. Sem referência local, pedir que o comprador selecione a operação. Carrinhos iguais podem representar compras distintas.
- `POST /checkouts/:checkoutId/client-secret` com CSRF e corpo vazio ou `{}` consulta exclusivamente a intenção já vinculada. Sucesso 200 com `{checkoutId,financialStatus,clientSecret}`. Exige estado local `awaiting_payment` ou `attempt_failed` e estado Stripe `requires_payment_method`, `requires_confirmation` ou `requires_action`, sem recebimento, vínculo e revisão ainda válidos. Em 409 voltar à leitura. A API não entrega o segredo após confirmação. Manter o [segredo](https://docs.stripe.com/api/payment_intents/object) apenas em memória para Elements. Nunca incluir em URLs, logs, storage ou estado da navegação. Tratar e limpar parâmetros sensíveis de retornos Stripe antes de telemetria ou navegação.
- Consultar com intervalos de 2, 3, 5 e 10 segundos respeitando o maior Retry-After aplicável, por até dois minutos de espera ativa. Pausar em aba oculta. Depois, permitir consulta posterior e explicar o estado. Não criar outra intenção ao expirar a espera. Interromper polling em confirmação, cancelamento, revisão ou inconsistência. Iniciar nova referência somente por decisão explícita de nova compra, após esclarecer qualquer resultado pendente. Não gerar UUID novo para resolver 409.

Consulta individual confirmada 200:

```json
{
  "checkoutId": "71652480-a15c-48ee-916a-9049de089545",
  "attemptId": "0d1846cd-9d87-47df-bb87-51d82d97f4ae",
  "financialStatus": "confirmed",
  "amountCents": 2598,
  "currency": "brl",
  "orderId": "507f1f77bcf86cd799439011",
  "products": [{"id":7,"quantity":2,"unitPriceCents":1299,"subtotalCents":2598}]
}
```

`orderId` fica null antes de confirmed. Checkouts BE-08 podem ter `attemptId` null. Limpar o carrinho apenas após confirmação do servidor, uma vez por checkout e usuário. Conciliar linhas do snapshot com a versão do carrinho na saída. Preservar unidades adicionadas depois. Se não for possível distinguir exclusão e reinclusão, solicitar decisão do comprador. Não emitir POST /order. O React atual ainda usa o contrato antigo e ficará incompatível até a FE-03.2.

## Validação e evidências

```powershell
node --test
node --test integration/paymentMongo.js
node --test integration/paymentIdempotencyMongo.js
git diff --check
```

Baseline mantida, 177 testes anteriores do Back-End, 1 de integração MongoDB e 6 do React. Total atual 197 na suíte principal, 1 na integração anterior, 18 na integração nova e 6 no React, 222 aprovados, zero falhas, ignorados ou cancelados. Os dois ensaios externos abaixo são adicionais. Os testes anteriores mantêm as verificações de autorização, preços, unicidade e associação, com adaptação de referência, respostas, revisão e simulações. A suíte de preços usa sessões distintas para não esgotar o limite de uma conta. A integração anterior isola a tentativa nas provas dos índices antigos.

A verificação React da Phase 2 executou diretamente os scripts equivalentes via Node, ESLint e Vite sem outro gerenciador, com saída temporária. Lint, build e git diff --check passaram. Persiste o aviso de chunk grande. No Back-End, pnpm 12.6.0 e dependências existentes. O Biome original rejeita `schema`. A checagem dos arquivos JS alterados usou cópia temporária da configuração com `$schema`, sem mudar o arquivo do projeto.

| Cenários do pedido | Exercício e evidências |
| --- | --- |
| 1–10 | checkoutAttempt, cartPricing e paymentIdempotencyMongo. UUID, normalização, preço congelado, repetição, conflito, proprietários, compras iguais, três processos de reserva e dez POSTs concorrentes. |
| 11–16 | Interrupção antes do transporte, perda e retomada do envio, persistência de vínculo antes e depois do commit, reinício após reserva e após resposta Stripe. |
| 17–23 | Seis recuperações concorrentes, falhas injetadas do banco e provedor, socket fechado, dados de primeira chamada vencida, chave esgotada, lease expirado e executor antigo. |
| 24–30 | paymentRecovery, stripeWebhook, paymentIdempotencyMongo e script individual. Vínculo por evento de criação e consulta direta, sucesso perdido, divergência de valor, moeda, proprietário e ambiente. |
| 31–34 | Execução sobreposta de lotes, reconciliação terminal repetida, página incompleta, candidatos múltiplos, 27 reservas para lote de 25, pico de três tarefas e backoff. |
| 35–43 | stripeWebhook, paymentEvents e ambas as integrações MongoDB. Bytes, assinatura, timestamps, duplicação, concorrência, ordem, evento antecipado, falha de entrega durável e preservação operacional. |
| 44–55 | checkoutRecovery, cors, cartPricing e integrações. Nova sessão, referência perdida, consulta e paginação, segredo autorizado, bloqueio após pagamento, ausência de segredo persistido, no-store, CSRF e linhas congeladas. |
| 56–66 | Suítes anteriores, integração BE-08, testes de sessão, preços e propriedade, autenticação de administrador atual, ausência de Bearer, 410, históricos e bloqueio de produção. |

As falhas de rede e persistência são injetadas nos testes determinísticos. A janela de 23 h e leases vencidos usam datas persistidas de ensaio, sem alterar o relógio. A integração MongoDB usa bancos aleatórios com coleção descartável, PostgreSQL e Stripe simulados e assinaturas locais do SDK. As duas execuções externas usam APIs reais.

### Ensaio externo e BE-08.1

Para repetir, confirmar ambiente development ou test, credencial de teste, NTP, configuração da CLI e ausência de segredos nos logs. Definir `STRIPE_CLI_BIN` no processo de teste para o caminho do executável oficial. Cada comando a seguir cria **uma compra fictícia independente**. Exigem autorização para novo ensaio. Não executar para reconciliação de um checkout existente.

```powershell
node integration/paymentRecoveryStripe.js --run-test-payment
node integration/paymentRecoveryStripe.js --run-test-payment --early-webhook
```

O cliente isolado verifica livemode e horário HTTPS, inicia a CLI 1.57.0 em teste e compara em memória o segredo do listener ativo com o configurado antes de habilitar o ensaio. A API utiliza a configuração real sem editar .env. Windows Time sincronizado por SNTP. Nenhuma compensação de Date.now ou ampliação dos 300 segundos. O relay em loopback preserva bytes e assinatura da entrega CLI e repete a mesma entrega duas vezes. As reentregas são controladas, sem simular novas assinaturas da Stripe.

Em cada ensaio quatro POSTs com a mesma referência atingiram dois processos Express, com sessões reais, usuários em tabelas temporárias PostgreSQL por processo, catálogo PostgreSQL real e MongoDB isolado. Um processo terminou logo após receber a criação Stripe e antes do vínculo ou resposta HTTP. A API reiniciou e houve novo login. Após o lease real, a recuperação conferiu o evento de criação e recuperou a intenção. O cliente isolado usou `pm_card_visa` de teste via SDK. A consulta Stripe por inventário do período, retrieve e listagem de Charges confirmou uma intenção e uma Charge por checkout, modo de teste, succeeded e 2500 centavos BRL recebidos em cada ensaio. Nenhuma cobrança real.

| Evidência | Recuperação antes de pagar | Webhook anterior ao vínculo |
| --- | --- | --- |
| Checkout | b7def105-f33b-4e49-9a6c-4be1afe16db5 | 75e7b96f-3fdf-4c53-b597-2d76d9cca4c9 |
| PaymentIntent | pi_3UpvRTCjIJ5nKwtH0OHrervc | pi_3UpvWLCjIJ5nKwtH08yES04r |
| Charge | ch_3UpvRTCjIJ5nKwtH0fp17Q7Y | ch_3UpvWLCjIJ5nKwtH0ucdwM60 |
| Evento real | evt_3UpvRTCjIJ5nKwtH0EN8wWgH | evt_3UpvWLCjIJ5nKwtH0AhQu82q |
| HTTP inicial e duas reentregas | 200, 200, 200 | 503 com evento persistido, 200, 200 |
| MongoDB | be09_stripe_507598a821584a11bea2351aca2dce17 | be09_stripe_c57deb800ef14ba885e556697cce4bb7 |
| Resultado | 1 envio, 1 pedido confirmado, revisão 6 | 1 envio, 1 pedido confirmado, revisão 5, evento done |

No primeiro fluxo o proprietário recuperou o segredo, o terceiro recebeu 404 e o segredo passou a ser recusado com 409 após confirmação. No segundo o cliente de ensaio iniciou o pagamento antes da associação para provocar o evento antecipado. Após reconciliação o processador recuperou esse evento pela Stripe e concluiu a fila. O adaptador que protege inclusive o transporte do SDK foi exercitado no segundo ensaio. O primeiro ensaio comprova a validação complementar BE-08.1 com relógio normal. As evidências permanecem na Stripe de teste e nos bancos isolados. O listener temporário foi encerrado.

No banco principal devbackend foram criados os índices aprovados. Seis históricos preservados, com SHA-256 idêntico do conjunto ordenado por _id antes e depois do provisionamento. Inventário financeiro e lote único vazios. PostgreSQL manteve 4 contas, 4 categorias e 33 produtos.

## Limitações, operação e rollback

- Rodar o worker e o listener do ambiente de teste de forma supervisionada durante a integração da loja. A execução de teste não instala serviços. Limites HTTP por instância são auxiliares e reiniciam junto com a API. As garantias financeiras são persistentes.
- Referências distintas podem resultar em compras distintas. A coordenação de abas, os retornos do Stripe Elements, a limpeza de URLs e a reconciliação do carrinho permanecem tarefas da FE-03.2. Os ensaios externos não utilizaram React.
- Em incidente suspender criação, reenvio e worker. Preservar o recebimento seguro de webhooks e a consulta de pendências. Inventariar reservas, vínculos e eventos antes de qualquer repetição.
- Preservar documentos, índices, evidências, credenciais e alterações locais anteriores. Reverter o código somente em versão compatível com os estados e com criação suspensa se a idempotência for perdida. Nunca restaurar criação de pedido pelo cliente. Rollback não cancela nem estorna intenções.
- Revalidar assinatura, relógio, propriedade, unicidade e recuperação em ambiente isolado antes de reabrir. Não há dependências novas ou migration SQL. Produção, deploy e início automático da FE-03.2 seguem bloqueados. O contrato está apto para a implementação separada da FE-03.2 em teste.
