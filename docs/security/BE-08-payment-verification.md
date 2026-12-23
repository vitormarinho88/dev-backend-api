# BE-08 — Verificação de pagamentos e vínculo com pedidos

## Decisão e limites

Em 23/12/2026, após GO técnico e autorização da Phase 2, a BE-08 passou a usar um documento em `devbackend.orders` por checkout. O responsável também autorizou a Stripe CLI temporária para testes. O React e o arquivo `.env` real foram preservados. Produção continua bloqueada em `src/config/auth.js`. São aceitos apenas ambientes explícitos de desenvolvimento e teste.

O contrato antigo permitia que um cliente autenticado criasse um pedido sem pagar ou trocasse as linhas depois de pagar. O navegador fazia um POST independente para `/order`. A API consultava o catálogo duas vezes. A [BE-07](BE-07-server-side-pricing.md) demonstrou que duas unidades de R$ 12,99 geravam uma intenção de R$ 25,98 e, após a mudança para R$ 15,99, um pedido de R$ 31,98. A aplicação não recebia nem verificava uma referência de pagamento na criação do pedido. Não houve demonstração de aceitação explícita de uma intenção de terceiros.

O navegador também podia fechar antes da gravação, repetir o POST ou concluir a interface sem um pedido correspondente. Não havia estado financeiro persistente. O React ainda inclui o client secret na URL de conclusão e depende do POST retirado. A integração da loja continua pendente de autorização própria.

## Fluxo e representação financeira

1. Cookie HttpOnly, JWT HS256 com jti, origem, CSRF e existência da conta no PostgreSQL são verificados. A [BE-06](BE-06-order-ownership.md) continua definindo a propriedade e o acesso administrativo.
2. `checkout.js` e `cartPricing.js` validam os IDs e as quantidades. Apenas a consulta oficial a produtos e categorias define os preços e os dados de apresentação. A multiplicação e a soma usam BigInt antes da conversão validada para centavos inteiros.
3. A API exige configuração de teste e os dois índices financeiros. Gera o UUID `checkoutId` e grava o documento com `user.id` e `user.name` da sessão, `snapshot` e `payment`. Não há status operacional nesse momento.
4. A Stripe recebe exclusivamente total, moeda, métodos automáticos e metadata `userId` e `checkoutId`. A chave técnica de idempotência é derivada do UUID gerado nesta operação. Não há repetição automática pela aplicação.
5. A resposta de criação deve ter ID e client secret correspondentes, ambiente de teste, metadados e valores corretos, estado inicial `requires_payment_method` e valor recebido zero. A escrita condicional exige checkout iniciado e sem intenção. Somente após o vínculo persistido a API entrega o client secret ao cliente.
6. O webhook assinado ou a reconciliação explícita consulta a intenção persistida na Stripe. Uma única atualização condicional grava a confirmação e libera o pedido. A confirmação independe do navegador, da validade posterior do JWT e do catálogo atual.

Exemplo do conteúdo imutável do snapshot, em centavos de BRL.

```json
{
  "version": 1,
  "createdAt": "2026-12-23T12:00:00.000Z",
  "currency": "brl",
  "amountCents": 2598,
  "products": [
    {
      "id": 7,
      "name": "Mouse",
      "category": "Acessórios",
      "url": "/mouse.png",
      "quantity": 2,
      "unitPriceCents": 1299,
      "subtotalCents": 2598
    }
  ]
}
```

O nome do usuário é descritivo. A autorização usa o UUID autenticado. Alterar preço, nome, categoria, carrinho ou remover o produto não muda os valores congelados. A URL preserva a referência à imagem, sem garantir a disponibilidade futura do arquivo. Não há TTL ou prazo comercial novo.

O schema mantém checkout, usuário e snapshot imutáveis. Restringe as atualizações por campos e impede substituição do documento, gravação posterior via save e escrita em lote pelo modelo. A associação exige a ausência de ID anterior. A única cópia das linhas novas é o snapshot. O GET operacional deriva `products[].price` em centavos como string para manter o formato antigo. Acesso direto ao banco ou ao driver nativo é privilegiado e deve ser restrito. Os mecanismos do Mongoose não substituem permissões do banco.

## Persistência e concorrência

O MongoDB standalone permite [atomicidade por documento](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/). Não há transação entre PostgreSQL, MongoDB e Stripe. A operação de confirmação não cria um segundo pedido. Não há fila, worker, Redis ou migration SQL.

Antes da ativação, inspecionar tipos, identificadores ausentes e duplicidades no banco local. O provisionamento aprovado e executado foi:

```powershell
node scripts/paymentIndexes.js
```

O script cria explicitamente os índices únicos parciais `unique_checkout` em `checkoutId` e `unique_payment_intent` em `payment.paymentIntentId`, ambos filtrados pelo tipo string. Não remove índices. A API verifica as definições antes da operação financeira. O schema desabilita criação automática de índices. Se houver incompatibilidade, manter o checkout suspenso e resolver os dados por procedimento aprovado. [Índices parciais do MongoDB](https://www.mongodb.com/docs/manual/core/index-partial/)

Havia seis pedidos no banco local sem checkout, snapshot ou referência de pagamento. O GET e o PUT operacionais aceitam documentos legados sem os três campos e pedidos novos confirmados. Os registros legados continuam sem comprovação financeira. Não inferir pagamento de um status operacional. Nenhum histórico foi migrado ou atualizado.

A confirmação usa `updateOne` sem upsert, condicionado ao documento, proprietário, checkout, intenção, estado e revisão lidos. A escrita incrementa a revisão e usa confirmação de escrita com journal e maioria. Num standalone isso não fornece redundância. O último evento aplicado é gravado junto com a transição. A deduplicação financeira usa estado terminal, revisão e unicidade persistente, inclusive quando chegam IDs de evento diferentes. Não há lista ilimitada de eventos. Uma entrega sem mudança de estado pode consultar a Stripe novamente. O efeito financeiro continua único.

Se uma atualização concorrente vencer, o serviço confere o resultado persistido. Se o estado ainda exigir nova decisão, solicita reentrega. A perda da resposta HTTP após o commit não repete a confirmação e não redefine o status operacional.

## Webhook e segurança

Usar uma chave secreta de teste em `STRIPE_SECRET_KEY` e o segredo exclusivo do listener em `STRIPE_WEBHOOK_SECRET`. Manter JWT e CSRF independentes. Não registrar segredos, assinaturas completas, cookies, respostas brutas ou URLs contendo client secrets. O formato local é verificado na configuração. Apenas uma entrega autêntica comprova que o segredo corresponde ao endpoint. Sem configuração aceitável o fluxo financeiro retorna 503. O restante da API permanece disponível quando as demais dependências estão prontas.

A rota dedicada `POST /webhooks/stripe` em `src/app.js` usa `express.raw` para JSON sem descompressão antes de CORS, cookies, JSON, urlencoded e do roteador do navegador. Só essa rota usa autenticação pela assinatura. CORS não autentica o webhook. As demais escritas preservam a proteção contra CSRF e as regras da [FE-03.1](FE-03.1-remove-legacy-bearer.md).

A versão instalada é stripe-node 23.1.0, API padrão 2026-10-28.endive. Para eventos snapshot, `stripe.webhooks.constructEvent` verifica bytes originais, Stripe-Signature e segredo, com a tolerância padrão de 300 segundos. O handler também recusa timestamps excessivamente futuros. Manter o relógio sincronizado. Não ampliar a tolerância para compensar desvio. [Webhooks Stripe](https://docs.stripe.com/webhooks) e [SDK Node](https://github.com/stripe/stripe-node#webhook-signing).

| Evento | Efeito possível |
| --- | --- |
| payment_intent.succeeded | Confirma somente após validar o objeto assinado e o objeto recuperado |
| payment_intent.processing | Acompanha processamento assíncrono |
| payment_intent.payment_failed | Registra tentativa rejeitada quando a intenção atual indica falha |
| payment_intent.canceled | Registra cancelamento financeiro da intenção |

Não se usa a ordem de chegada nem `event.created` como autoridade. Eventos suportados são correlacionados pelo ID persistido. O [PaymentIntent recuperado](https://docs.stripe.com/api/payment_intents/retrieve) precisa corresponder à intenção, checkout, usuário, modo de teste, moeda e valor do snapshot matematicamente válido. A confirmação exige `succeeded`, `amount === amount_received === snapshot.amountCents` e proprietário existente. No webhook, exige também evento de sucesso com evidência compatível. Metadata sozinha não estabelece vínculo. Pagamento parcial, captura pendente, ação ou confirmação do cliente, processamento, tentativa rejeitada e cancelamento não liberam pedidos.

| Estado financeiro | Tratamento |
| --- | --- |
| initiated | Documento anterior à criação externa |
| association_uncertain | Falha de criação ou associação que exige verificação |
| awaiting_payment | Vínculo persistido e aguardando pagamento |
| processing | Pagamento assíncrono em andamento |
| attempt_failed | Tentativa rejeitada, nova tentativa da mesma intenção pode funcionar |
| canceled | Intenção cancelada, sem liberação |
| inconsistent | Divergência, intenção inexistente ou proprietário ausente, exige revisão |
| confirmed | Valor recebido e momento de confirmação persistidos com Pedido Realizado |

O PUT administrativo usa apenas os estados operacionais já presentes no painel. Não altera a confirmação. Cancelamento operacional não gera estorno. Reembolsos, contestações, captura manual e expiração comercial exigem decisões futuras.

## Contratos HTTP

| Operação | Contrato |
| --- | --- |
| POST /create-payment-intent | Cookie e CSRF. Produtos com id e quantity. Ignora preço e opções externas. 200 com checkoutId, clientSecret, amountCents, currency, financialStatus e dpmCheckerLink |
| GET /checkouts/:checkoutId | Cookie, conta atual e proprietário, inclusive para administradores. 404 uniforme para ID inválido, ausente ou de terceiro. Sem efeito financeiro |
| POST /order | 410 após autenticação e CSRF para corpo válido. Nenhum pedido é criado |
| GET /order | Pedidos operacionais e históricos com isolamento por proprietário e autorização administrativa atual |
| PUT /order/:id | Administrador atual e CSRF. Aceita somente status operacional permitido. Pendente recebe 404 |
| POST /webhooks/stripe | Assinatura obrigatória. 400 para evento inválido, 413 para excesso de tamanho, 503 se indisponível ou recuperável, 200 para evento ignorado, efeito durável ou repetição segura |

Exemplo de entrada para iniciar o checkout.

```json
{"products":[{"id":7,"quantity":2}]}
```

Exemplo da leitura autenticada antes da confirmação.

```json
{"checkoutId":"<uuid>","financialStatus":"processing","amountCents":2598,"currency":"brl","orderId":null}
```

Após confirmação, `financialStatus` é `confirmed` e `orderId` recebe o identificador do documento. O GET não entrega credenciais. Tanto o POST financeiro quanto as consultas de checkout e de pedidos desabilitam cache.

### Compatibilidade React pendente

Em CartResume, enviar apenas IDs e quantidades e exibir o total oficial. Em Checkout e CheckoutForm, usar o ID de checkout para retomada, tratar navegação sem state, configurar return_url e remover o POST /order. Em CompletePayment, consultar o checkout com Axios autenticado, limitar e espaçar consultas e aguardar confirmação. Não construir URLs com client secret. Limpar parâmetros sensíveis acrescentados no retorno da Stripe. Reautenticar se necessário. CartContext deve preservar itens novos enquanto remove apenas os comprados após confirmação. Não repetir pagamentos ao esgotar a espera.

## Falhas e recuperação

- Erros na validação, catálogo, índices ou gravação inicial impedem a criação externa. Em falha externa, a API responde 502 sem entregar segredo. Se a associação falhar, investigar `initiated` e `association_uncertain` pelo checkoutId e comparar com o registro da Stripe. Um vínculo já persistido não é sobrescrito pela marcação de erro.
- Um pagamento sem vínculo gera aviso com referências e 503. A entrega não é reconhecida como concluída. Não associar automaticamente por metadata. Conservar a evidência da Stripe e encaminhar para revisão. Não há recuperação automática de intenção órfã.
- Falhas transitórias do banco ou da Stripe devolvem 503. Inconsistências permanentes associadas ficam registradas com motivo e sem liberação. Não há etapa intermediária local entre pagamento confirmado e pedido liberado.
- Reentregar o evento pela Stripe quando disponível. As [tentativas de entrega](https://docs.stripe.com/events/how-events-work#automatic-retries) são limitadas. Não depender da CLI para guardar eventos durante indisponibilidade. Para um checkout pendente com vínculo já persistido, o operador pode executar a reconciliação abaixo no ambiente local configurado. O comando busca o PaymentIntent diretamente e aplica as mesmas validações e atualização condicional. Não altera estados terminais nem cria novas intenções.

```powershell
node scripts/reconcilePayment.js "UUID_DO_CHECKOUT"
```

Se a confirmação no provedor ocorreu e a gravação falhou, conferir novamente o checkout após reconciliação antes de tentar outra compra. A BE-09 ainda precisa tratar repetição de requisições do navegador, múltiplos checkouts independentes, operações externas incertas e recuperação automatizada.

## Validação local

Iniciar PostgreSQL e MongoDB locais. Confirmar modo de teste pela API, sincronizar o relógio e iniciar a [CLI oficial](https://docs.stripe.com/cli) autenticada em teste. Nunca passar chaves pela linha de comando.

```powershell
stripe listen --events payment_intent.succeeded,payment_intent.processing,payment_intent.payment_failed,payment_intent.canceled --forward-to localhost:3001/webhooks/stripe
```

Disponibilizar o segredo específico do listener apenas no ambiente da API e iniciar com `pnpm dev`. Criar uma conta e um produto fictícios. Capturar o checkout de duas unidades a 1299, consultar a intenção na Stripe e alterar o produto para 1599. Confirmar com [método de teste oficial](https://docs.stripe.com/testing) e conferir o evento, a revisão única e total de 2598 após reentrega e reinício. Limpar somente as entidades fictícias deste ensaio.

```powershell
node --test
node --test integration/paymentMongo.js
git diff --check
```

A suíte principal usa assinaturas geradas em memória pelo SDK. A segunda execução usa um banco local isolado com nome aleatório, cria e remove exclusivamente a coleção de ensaio e utiliza Stripe simulada. Exercita índices reais, imutabilidade, 12 entregas concorrentes com três IDs, reconexão e autorização. São 177 testes principais, um de integração persistente e seis do Front-End, todos aprovados. Lint e build do React passaram com aviso de tamanho de chunk. O Biome original rejeita a chave schema. A verificação dos 22 arquivos JS usou uma cópia temporária com $schema. Não houve alteração da configuração original.

### Adaptações da baseline

- `cartPricing.test.js` mantém autenticação, catálogo, limites, erros de parser, cálculo e opções Stripe. Para corpos válidos, o POST legado retorna 410. A intenção exige também snapshot, checkoutId e chave técnica. Falhas externas preservam o documento inicial. O teste de corrida agora exige 2598 sem segunda precificação. Foram adicionados testes de índices ausentes, gravação e associação.
- `orderController.test.js` preserva o isolamento e a revogação, exige o filtro operacional em GET e PUT, testa a recusa do POST forjado e verifica usuário ausente, falha de acesso e IDs estruturados no endpoint ativo.
- `sessionCookieRoutes.test.js` verifica que o CSRF compartilhado entre abas alcança a rota retirada sem criar pedido. O teste de revogação usa um estado operacional permitido.
- `stripeWebhook.test.js` cobre assinatura, corpo, configuração, ambiente, estados, divergências, recuperação, reentrega e autorização da rota. Não se criaram funcionalidades de captura manual, reembolso ou expiração para os testes.

### Evidência externa de 23/12/2026

Foram utilizados PostgreSQL, MongoDB, processos reais da API, Chrome headless com perfil isolado e página local de ensaio, Stripe CLI 1.57.0 temporária e modo de teste comprovado por livemode=false. A confirmação foi iniciada pelo SDK com pm_card_visa após logout e fechamento do navegador. O React não participou. Um encaminhador local em memória preservou os bytes e o cabeçalho originais da CLI e repetiu a mesma entrega para a API. As repetições controladas não são eventos independentes produzidos pela Stripe.

| PaymentIntent de teste | Evento real de sucesso | Resultado |
| --- | --- | --- |
| pi_3UpthTCjIJ5nKwtH1zvddjmW | evt_3UpthTCjIJ5nKwtH1SYhDx4F | 400 por desvio de relógio. Sem confirmação local |
| pi_3UptiBCjIJ5nKwtH0hGzclUK | evt_3UptiBCjIJ5nKwtH0onHBWeX | Quatro respostas 200 simultâneas, uma confirmação |
| pi_3UptjvCjIJ5nKwtH1x1HBhtY | evt_3UptjvCjIJ5nKwtH1OVLkSB8 | Mesmo resultado e reconciliação após segundo reinício |

O relógio local estava cerca de 1743 segundos atrás da Stripe. Nos dois ensaios aprovados o lançador ajustou apenas Date.now nos processos descartáveis da API com o horário da resposta HTTPS autenticada da Stripe. Não se alterou o relógio do Windows, o código de produção, a tolerância ou a assinatura recebida. O ambiente normal precisa de sincronização antes de uso.

As três intenções fictícias ficaram na Stripe de teste como succeeded, com 2598 centavos BRL recebidos cada. Não houve intenção não utilizada nem cobrança real. As duas execuções aprovadas confirmaram identidade, proteção CSRF, consulta do proprietário, recusa de assinatura falsa, reinício com checkout pendente, preço original, unicidade, restrição administrativa, revogação e logout. A última reentrega preservou Pedido pronto. Ao fim restaram quatro contas, quatro categorias, 33 produtos e seis pedidos legados no banco local. CLI e perfis temporários foram removidos.

## Contenção e rollback

1. Suspender novos checkouts no navegador e na API. Preservar a recepção e a reconciliação de pagamentos já iniciados sempre que possível.
2. Inventariar os documentos iniciados, pendentes, incertos e inconsistentes. Conferir a Stripe antes de qualquer nova tentativa.
3. Preservar documentos, metadados, índices e evidências. Não restaurar uma versão que exponha pendências no GET ou permita execução pelo PUT. O código anterior também poderia voltar a criar pedidos sem pagamento.
4. Validar a reversão em cópia isolada, sem descartar alterações locais dos repositórios. Repetir autenticação, autorização, assinatura e testes de duplicidade. Nunca usar rollback do código como cancelamento ou estorno.
5. Manter produção bloqueada. A integração da loja exige o novo contrato do React, horário confiável e um listener configurado no ambiente de teste.
