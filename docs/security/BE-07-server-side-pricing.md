# BE-07 — Preços oficiais no checkout

## Resultado e escopo

O Back-End calcula em centavos de BRL o valor de cada PaymentIntent usando o catálogo do PostgreSQL. A criação de pedidos aplica as mesmas validações e os mesmos cálculos. O vínculo financeiro entre as duas operações continua pendente. Uma chamada válida a `POST /order` ainda não comprova pagamento.

## Diagnóstico em 22/12/2026

O controller de `POST /create-payment-intent` multiplicava `price` por `quantity` do corpo, somava as linhas e multiplicava o resultado por 100. Aceitava preços e quantidades numéricos sem exigir positividade ou integralidade. O cliente controlava o valor por meio das linhas, embora o controller já fixasse `brl` e não lesse diretamente `amount`. Não havia consulta ao catálogo, verificação de existência dos IDs ou metadado de identidade na intenção. A rota já exigia cookie e CSRF.

O controller de `POST /order` da [BE-06](BE-06-order-ownership.md) usava a identidade autenticada e os preços do banco. Contudo, aceitava carrinho vazio e quantidades inválidas. Produtos ausentes podiam desaparecer do resultado da consulta em lote. Em duplicatas, o pedido usava a primeira quantidade encontrada enquanto o pagamento somava todas as linhas. O pedido não persiste total nem identificador da intenção.

### Evidência da unidade monetária

- O model Sequelize e a migration `20260831192652-create-products-table.cjs` declaram `id` e `price` como `INTEGER`. A inspeção de leitura no PostgreSQL confirmou os tipos e 33 preços positivos entre 2.500 e 2.000.000. Nenhum produto estava sem nome ou categoria associada na consulta local.
- O tipo inteiro por si só não determina a unidade. O catálogo inicial, a vitrine, o carrinho e a tabela administrativa usam os mesmos inteiros. O utilitário `formatPrice` divide por 100 para exibir BRL. Por exemplo, o valor armazenado 25590 é exibido como R$ 255,90. O contrato de consumo do catálogo é em **centavos**.
- O multiplicador antigo aplicava uma segunda conversão. Para 3000 centavos no carrinho, o valor enviado seria 300000 centavos. Com preços manipulados, o valor podia ser reduzido ou aumentado arbitrariamente.
- Há um risco preexistente na escrita administrativa. O formulário de edição inicializa o campo com `product.price / 100`. Tanto ele quanto o cadastro enviam o número digitado diretamente. O controller de produtos não reconverte reais. Isso pode gravar um inteiro em escala incorreta ou falhar com frações. O checkout não consegue inferir a intenção comercial de um inteiro válido. Recomenda-se revisar separadamente a unidade dos formulários e auditar os preços comerciais antes de produção. Nenhum formulário, preço ou registro histórico foi alterado.

## Fluxo e contrato

Após os parsers globais continuam em vigor autenticação por cookie e CSRF. As duas rotas POST passam pelo middleware `src/app/middlewares/checkout.js`. Ele valida o carrinho antes de consultas, confirma a conta atual de `request.userId` com `findCurrentAccess` e obtém uma cotação local à requisição. Os controllers usam somente esse resultado e a identidade autenticada. O middleware não usa a claim administrativa para conceder acesso. GET e PUT de pedidos mantêm as garantias da BE-06. A [FE-03.1](FE-03.1-remove-legacy-bearer.md) continua exigindo HS256, `jti`, cookies HttpOnly e rejeição de Authorization.

Exemplo de corpo aceito por ambas as rotas, com cookies de sessão e CSRF, origem permitida e cabeçalho `X-CSRF-Token` correspondente.

```json
{
  "products": [
    { "id": 7, "quantity": 2, "price": 1 },
    { "id": 9, "quantity": 1, "price": 999999 }
  ],
  "amount": 1,
  "currency": "usd"
}
```

Apenas `id` e `quantity` de cada linha têm efeito. Preço é opcional e ignorado para compatibilidade com `CartResume` e `CheckoutForm`. Totais, subtotais, descontos, cupons, taxas, frete, moeda, opções Stripe, identificadores de usuário, status, permissões e metadados do cliente não são repassados. O servidor não lê localStorage.

### Validação e limites técnicos

| Dado | Regra e justificativa |
| --- | --- |
| `products` | Array de 1 a 1.000 linhas. O teto técnico limita o tamanho da consulta SQL, os objetos carregados e o trabalho por requisição. O limite de corpo do Express continua valendo. Não havia teto comercial configurado. |
| `id` | Número inteiro seguro entre 1 e 2.147.483.647, compatível com a chave incremental PostgreSQL. |
| Duplicatas | HTTP 400 em ambas as rotas. O carrinho React já aumenta a quantidade de uma linha por ID. A rejeição evita interpretações divergentes ou divisão artificial de quantidades. |
| `quantity` | Inteiro positivo seguro. A soma das unidades não pode superar 99.999.999, pois cada unidade válida custa ao menos um centavo. Não há conversão de strings, arrays, booleanos ou objetos. |
| Preço | Inteiro positivo do PostgreSQL, em centavos. Valor ausente, não finito, fracionário, negativo, zero ou fora do tipo do banco indica inconsistência. Não há arredondamento. |
| Total | De 50 a 99.999.999 centavos, inclusive. O piso segue a [tabela da Stripe para BRL](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts). O teto de oito dígitos segue o [contrato de criação do PaymentIntent](https://docs.stripe.com/api/payment_intents/create). Meios de pagamento podem ter restrições próprias. |

Não existem campos de disponibilidade ou estoque. `offer` é uma marca de apresentação, sem fórmula de desconto no fluxo atual. Não há regras de frete, impostos, taxas ou cupons a aplicar. Não foram criadas políticas comerciais.

### Consulta e cálculo

`src/app/services/cartPricing.js` não depende de HTTP. `parseCart` produz um mapa de IDs e quantidades. `priceCart` faz uma única consulta `Product.findAll` com os IDs validados e a categoria. Verifica a correspondência integral dos resultados, rejeita linhas repetidas ou inesperadas do banco e recompõe as linhas por ID, independentemente da ordem da consulta. Confere também os dados necessários ao schema de pedido, incluindo nome, URL e categoria. Nenhum pedido parcial ou intenção é criado em caso de falha.

A multiplicação de preço por quantidade e a soma usam `BigInt`. Cada subtotal é positivo, então ultrapassar o teto durante a soma encerra a operação. Somente o total final dentro da faixa vira `Number` para o SDK. Para os produtos fictícios dos testes, 1299 × 2 + 402 × 1 = 3000 centavos, ou R$ 30,00. Não há multiplicação adicional por 100.

### PaymentIntent e pedido

O objeto enviado ao SDK para o exemplo, com os preços fictícios acima, tem somente estes campos.

```json
{
  "amount": 3000,
  "currency": "brl",
  "automatic_payment_methods": { "enabled": true },
  "metadata": { "userId": "<UUID autenticado>" }
}
```

O UUID interno é o único metadado. O servidor não envia nome, e-mail, JWT, CSRF ou segredos nesses campos. A resposta 200 usa `Cache-Control: no-store` e mantém as duas propriedades esperadas pelo Front-End.

```json
{
  "clientSecret": "<client secret desta intenção para Stripe Elements>",
  "dpmCheckerLink": "https://dashboard.stripe.com/settings/payment_methods/review?transaction_id=<id>"
}
```

O client secret da intenção é necessário ao Stripe Elements. A chave privada da conta não é devolvida. O cliente existente passa o client secret na URL de conclusão, ponto de atenção para revisão separada de histórico e logs do navegador. Não registrar essa URL, cookies ou credenciais.

`POST /order` retorna 201 com o documento MongoDB. Mantém proprietário e nome da sessão, status inicial `Pedido Realizado` e linhas oficiais. O schema existente serializa o preço unitário em centavos como string. O total é validado sem criar um novo campo persistido. Não houve alteração de schema ou migração.

### Erros

| HTTP | Condição |
| --- | --- |
| 400 | JSON malformado, estrutura inválida, ID ou quantidade indevidos, duplicação, produto ausente ou total fora da faixa. |
| 401 | Sessão ausente, inválida, expirada, Authorization em rota protegida ou conta removida na verificação de acesso. |
| 403 | Origem recusada ou falha de CSRF. |
| 413 | Corpo além do limite do parser. Erros de entrada dos parsers nas duas rotas POST recebem JSON genérico, sem página de depuração. |
| 500 | Falha de banco, registro inconsistente, resposta impossível do catálogo ou falha de persistência do pedido. |
| 502 | Falha do SDK ou resposta sem ID ou client secret. Não há indicação de pagamento confirmado. |

As respostas de erro não incluem stack, payload interno, segredos ou dados do banco. Os controllers não registram os erros financeiros brutos. A aplicação faz uma chamada de criação por tentativa válida. Configurou-se `maxNetworkRetries: 0`. O [SDK Node da Stripe](https://github.com/stripe/stripe-node#network-retries) ainda pode repetir uma conexão encerrada por `ECONNRESET` ou `EPIPE`. Não foi implementada repetição pela aplicação. Em resposta incerta, verificar a Stripe antes de uma nova tentativa.

## Limite entre intenção e pedido

O preço é oficial no instante de cada consulta. O pedido e a intenção são operações independentes. O teste controlado usa 2 unidades a 1299 na primeira consulta e muda apenas o catálogo simulado para 1599 na segunda. O PaymentIntent continua em 2598 e as linhas do pedido somam 3198. Mesmo sem alteração de preço, o cliente pode mudar o carrinho entre as chamadas ou pedir a criação do pedido sem ter pago. O valor exibido no navegador também pode estar desatualizado.

- **Proposta para BE-08, sujeita a aprovação.** Criar no servidor um registro imutável do checkout com identificador próprio, usuário, produtos, quantidades, preços unitários, moeda, total e validade. Associar a intenção a esse registro. Antes de gerar o pedido, verificar no servidor o vínculo do usuário, o estado da intenção, a moeda e o montante efetivamente recebido. Usar as linhas congeladas na compra e definir como tratar alterações, expiração e conciliação. Metadados isolados não comprovam o vínculo.
- **Risco para BE-09.** Cliques repetidos, falhas de rede e reenvios podem gerar várias intenções ou pedidos. Avaliar chaves de idempotência por operação e unicidade persistida da conversão de intenção em pedido. Não há garantia de execução única nesta entrega.

Nenhum desses mecanismos futuros foi implementado. Não foram adicionados webhooks, confirmação de pagamentos pela API, novas transições de status ou persistência de cotações.

## Testes e evidências

Baseline de 103 testes do Back-End e 6 do Front-End. Após a BE-07, `node --test` aprovou 142 e `yarn test` aprovou 6. Total de 148 aprovados, sem falhas, ignorados ou cancelados. Os 39 novos testes de `test/cartPricing.test.js` usam modelos simulados, HTTP real local e interceptação de `paymentIntents.create` para comparar os argumentos completos. Não usam a Stripe externa.

| Cenários do pedido | Cobertura |
| --- | --- |
| 1 a 8 | Cookies, expiração, Bearer, conflito de credenciais, CSRF, identidade e zero escritas nas recusas. |
| 9 a 24 | Validação nas duas rotas, duplicação, limites, ausência parcial e consulta em lote. O cenário 15 de indisponibilidade não se aplica por inexistência desse estado. |
| 25 a 39 | Preços adulterados ou ausentes, totais, moeda, descontos, quantidades, catálogo inválido, estouro, limites inclusivos e falha de banco. No cenário 34 não há coluna decimal em reais. R$ 12,99 é representado por 1299 e preço fracionário no banco é rejeitado. O cenário 35 verifica a ausência de dupla conversão. |
| 40 a 46 | Argumentos exatos do SDK, opções e metadados, contrato da resposta e falhas seguras. |
| 47 a 52 | Propriedade, isolamento, administrador atual, preço estável e alteração entre chamadas. |
| 53 a 59 | Suítes anteriores, integração no navegador e bloqueio de produção. |

### Adaptações individuais de testes existentes

1. `test/orderController.test.js`, conta removida. A criação passa a usar um item válido para alcançar a verificação de conta e manter 401 sem consulta de produtos ou escrita.
2. `test/orderController.test.js`, falha de acesso. O POST usa um item válido para que o erro simulado do PostgreSQL continue retornando 500 antes do MongoDB.
3. `test/sessionCookieRoutes.test.js`, segunda aba. O caso de sucesso usa uma linha e um produto simulado completo para continuar verificando reutilização de CSRF, identidade e uma única criação 201.

Nos três casos o carrinho vazio anterior passaria a receber 400, agora verificado separadamente. Nenhum teste foi removido.

### Integração em modo de teste

Em 22/12/2026, Chrome headless com perfis temporários, Vite em 5174, API em 3002, PostgreSQL e MongoDB locais. A verificação de ambiente exigiu chaves de teste e `livemode=false` no SDK antes de iniciar as operações. Em cada execução houve uma conta, uma categoria e dois produtos fictícios, com preços 1299 e 402. Login pela interface, cookies HttpOnly, identidade, recusa 403 sem CSRF, painel administrativo, revogação e logout seguido de 401 foram verificados.

A tabela registra objetos que permanecem **apenas na Stripe de teste**. As três intenções foram recuperadas diretamente com `paymentIntents.retrieve`. Todas retornaram `currency=brl`, `livemode=false` e somente `userId` nos metadados, correspondente à conta de cada ensaio.

| Ensaio | PaymentIntent | amount | amount_received | Estado e Charge |
| --- | --- | ---: | ---: | --- |
| Preços 1 e 999999, total, moeda, desconto e identidade adulterados via Axios | `pi_3UpYpNCjIJ5nKwtH1xAdMIrt` | 3000 | 0 | `canceled`, sem cobrança |
| Checkout legítimo e confirmação com método de teste do SDK | `pi_3UpYpPCjIJ5nKwtH11duwREU` | 3000 | 3000 | `succeeded`, `ch_3UpYpPCjIJ5nKwtH1TL01QAS` |
| Checkout completo com formulário real em modo de teste | `pi_3UpYpwCjIJ5nKwtH1Z2GHI9w` | 3000 | 3000 | `succeeded`, `ch_3UpYpwCjIJ5nKwtH1epJ5rEz` |

A primeira execução cancelou a intenção adulterada. O controle de preenchimento do navegador considerou campos auxiliares vazios e não submeteu o formulário legítimo. A intenção legítima foi conferida e confirmada com [método de teste da Stripe](https://docs.stripe.com/testing), seguida de POST pelo Axios real. Em nova execução independente, a confirmação pelo Payment Element acionou automaticamente o POST do `CheckoutForm` e a página `CompletePayment` mostrou a intenção correta com `succeeded`. O uso do SDK para confirmação foi restrito ao ensaio externo.

Em cada execução, o MongoDB registrou um pedido com o proprietário esperado e preços, quantidades e soma conferidos. A limpeza por identificadores próprios retirou apenas os dados locais fictícios. Restaram 33 produtos e 6 pedidos históricos, sem contas, categorias, produtos ou pedidos do ensaio. Não houve cobrança real nem intenção criada pelo teste aguardando pagamento.

### Ferramentas e estado do Git

`yarn lint`, `yarn build` em diretório temporário e `git diff --check` nos dois projetos passaram. O build conserva aviso de chunk acima de 500 kB. O Back-End não tem script de build. O Biome original recusa a chave `schema`. Os nove arquivos JavaScript passaram com cópia temporária usando `$schema`. O arquivo original não foi editado.

A referência inicial do Back-End era `80d8f8a` com exclusões locais e dois componentes de segurança não rastreados, `src/app/csrfToken.js` e `src/app/middlewares/csrf.js`. O Front-End estava em `67fb5d3` com alterações próprias. Preservar a árvore completa. Nenhuma dependência nova, mudança de segredo, commit ou deploy.

## Rollback e contenção

1. Se houver regressão financeira, suspender o checkout nas duas rotas POST e conferir as intenções pendentes antes de repetir qualquer operação. A versão anterior aceita manipulação de preço e pode multiplicar indevidamente por 100.
2. Em uma cópia isolada do estado anterior à BE-07, restaurar juntos `src/app.js`, `src/routes.js`, os controllers de intenção e pedido e os dois testes adaptados. Separar o middleware, o serviço, os testes e esta documentação novos. Não restaurar a árvore inteira pelo hash, pois os componentes locais de CSRF não estão no commit.
3. Preservar as demais correções, os bancos, credenciais e arquivos do cliente. Não há migração a desfazer. O rollback de código não cancela intenções e não altera pedidos já emitidos.
4. Executar as suítes, conferir autorização e repetir o ensaio com catálogo conhecido e preços adulterados em modo de teste. Manter o checkout indisponível enquanto o valor ainda puder ser escolhido pelo cliente. Produção permanece bloqueada.
