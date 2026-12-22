# BE-06 — Propriedade e acesso aos pedidos

## Diagnóstico

Na árvore de trabalho da FE-03.1, `GET /order` exigia sessão, mas `OrderController.index` ignorava a identidade e executava `Order.find()`. Um cliente comum recebia a mesma lista global de um administrador, incluindo identificação do cliente, produtos e status. A causa da exposição entre contas era a falta de autorização por objeto na consulta. A restrição de navegação do painel React não protegia a API.

O POST já construía o proprietário a partir da sessão. O PUT já passava por autorização administrativa e extraía apenas o status. Não havia GET individual, exclusão, filtros de servidor nem paginação. A busca por ID existe somente no PUT. A intenção de pagamento não consulta nem grava pedidos. Nenhuma rota foi adicionada.

## Identidade e autorização

O cadastro gera um UUID no servidor. A migration de `users` define a chave primária UUID no PostgreSQL. O login emite a identidade dessa conta no cookie HttpOnly. O middleware de [autenticação da FE-03.1](FE-03.1-remove-legacy-bearer.md) valida HS256, tempos, UUID, tipos e `jti` UUID v4. Disponibiliza `request.userId` e `request.userName`. O nome é um retrato no momento do login, sem papel na autorização.

A API usa o UUID autenticado como string no campo obrigatório `user.id` de `src/app/schemas/Order.js`. O campo `user.name` serve à apresentação. O cliente não fornece a identidade. A claim `request.userIsAdmin` não define acesso aos pedidos.

A função `findCurrentAccess` extraída da BE-04 em `src/app/middlewares/admin.js` executa `User.findByPk(userId, { attributes: ["id", "admin"] })`. Cada GET e POST confirma a existência da conta. Cada PUT continua passando pelo middleware administrativo. Apenas `admin === true` no PostgreSQL autoriza escopo global e atualização. Uma falha dessa consulta encerra a operação antes de consultar ou gravar pedidos. Não há cache de permissão.

### Consulta no MongoDB

Para uma conta comum, inclusive após revogação, o controller passa este filtro a `Order.find` na própria consulta.

```js
{
  "user.id": request.userId,
  $expr: { $eq: [{ $type: "$user.id" }, "string"] },
}
```

A igualdade limita a busca ao UUID validado. A expressão de tipo impede que um array contendo o UUID, inclusive em um array de proprietários, satisfaça a igualdade. O servidor constrói os dois critérios. Nenhum operador, filtro ou identificador de query, corpo ou cabeçalho é mesclado a eles. Não há filtragem posterior em memória. A consulta administrativa é `Order.find({})`.

## Contrato HTTP

As três rotas permanecem depois de `routes.use(authMiddleware, csrfMiddleware)`. A leitura dispensa CSRF. A escrita exige origem permitida e par CSRF válido, conforme a [FE-02.2](FE-02.2-csrf-protection.md). O PUT executa autenticação, CSRF, autorização administrativa e controller, nessa ordem. O CORS continua restritivo. As respostas de pedidos não incluem credenciais.

| Operação | Entrada e sucesso | Recusas e erros |
| --- | --- | --- |
| `GET /order` | 200 com array de documentos, inclusive `[]` sem pedidos. Administrador atual vê a lista global. `Cache-Control: no-store` evita reutilização da lista entre sessões. | 401 se a conta não existir. Falha de consulta retorna 500 genérico. |
| `POST /order` | 201 com o pedido criado. Lê somente `products[].id` inteiro e `products[].quantity` numérica. Usa dados do catálogo, proprietário da sessão e status inicial `Pedido Realizado`. | 400 para formato inválido. Conta ausente recebe 401 ao verificar o vínculo. Falha de banco retorna 500 genérico. |
| `PUT /order/:id` | ObjectId hexadecimal de 24 caracteres e somente `status` string não vazia. 200 com `{"message":"Status update Succefully"}`, inclusive para o mesmo status. | 403 para conta ausente, comum ou revogada antes de examinar o ID. Para administrador, ID ou corpo inválido recebe 400, pedido não encontrado recebe 404 e falha de banco recebe 500 genérico. |

Em todas as rotas, sessão ausente, inválida ou expirada e qualquer `Authorization`, inclusive junto ao cookie, recebem 401 na autenticação. A origem recusada pelo CORS ou a falha de CSRF na escrita recebem 403. Uma recusa de autorização não executa a consulta de pedidos nem a escrita.

### Exemplos e compatibilidade

Com os cookies e o cabeçalho CSRF de [sessão](FE-02.1-cookie-auth.md), o checkout envia um corpo como o seguinte para `POST /order`.

```json
{"products":[{"id":7,"quantity":2,"price":42}]}
```

A resposta 201 tem o mesmo formato de documento consumido na lista. Campos extras na criação são ignorados, inclusive preço informado, proprietário, status, permissões e operadores. O servidor usa uma lista explícita de campos ao montar o pedido. O exemplo abaixo mostra os campos relevantes de uma resposta de listagem para uma conta fictícia.

```json
[
  {
    "_id": "507f1f77bcf86cd799439011",
    "user": {"id":"dca5fdea-37be-4e9a-a3d0-63d55a145335","name":"Cliente A"},
    "products": [
      {"id":7,"quantity":2,"price":"42","name":"Teclado","category":"Acessórios","url":"http://localhost:3001/product-file/teclado.png"}
    ],
    "status":"Pedido Realizado",
    "createdAt":"2026-12-21T15:00:00.000Z"
  }
]
```

O painel utiliza `useApiList('/order')`, exibe `user.name`, `_id`, `createdAt`, `status` e `products` e filtra status localmente. Envia `{"status":"Entregue"}` para `PUT /order/507f1f77bcf86cd799439011`. A API rejeita campos extras no PUT, inclusive tentativas de mudar a propriedade, e executa somente `Order.updateOne({ _id: id }, { $set: { status } })`. A verificação de `matchedCount` distingue ausência de pedido de uma atualização sem mudança de valor.

A lista para clientes ficou restrita. O PUT agora rejeita campos extras antes ignorados e retorna 404 para um ID válido sem correspondência, antes tratado como sucesso. O cliente atual envia somente status e trata a falha de atualização. Nenhuma mudança no Front-End foi necessária.

## Verificação histórica em 21/12/2026

A inspeção local leu apenas `user.id` de `devbackend.orders` e confrontou formato e correspondência com os UUIDs de `dev-gamers.users` em transação PostgreSQL de leitura. Antes e depois da integração havia seis pedidos, todos com identificador escalar válido, canônico e correspondente. Nenhum ausente, inválido ou órfão. Nenhum documento histórico foi alterado.

Um eventual registro sem vínculo verificável permanece fora da consulta comum. A administração mantém a visão global. Se surgirem inconsistências, separar os casos para conferir evidências de origem e submeter uma proposta específica antes de corrigir dados. Nunca inferir titularidade pelo nome. A comparação de UUIDs confirma a referência atual, sem comprovar a origem histórica de um UUID válido atribuído incorretamente.

## Validação

| Etapa | Back-End | Front-End | Total |
| --- | --- | --- | --- |
| Antes | 83 de 83 | 6 de 6 | 89 de 89 |
| Depois | 103 de 103 | 6 de 6 | 109 de 109 |

Nenhuma falha, cancelamento ou teste ignorado nas suítes. Os 83 casos anteriores permanecem. Em `test/sessionCookieRoutes.test.js` o caso de CSRF e revogação passou de `/order/1` para um ObjectId válido, mantendo as três verificações de acesso e a contagem de escritas.

- `node --test test/orderController.test.js` executa 20 casos HTTP com Express e modelos simulados. Contas independentes cobrem os dois proprietários, cliente sem pedidos, administrador ativo e revogado.
- Cenários 1 a 16 cobrem sessão, Bearer, escopo por UUID, argumentos de `Order.find`, referências inválidas, parâmetros forjados, troca de permissão e falha do PostgreSQL.
- Cenários 17 a 21 cobrem criação, campos protegidos, dados de catálogo, identificadores estruturados, conta removida e recusa antes da persistência.
- Cenários 22 a 26 não se aplicam à leitura individual, pois não existe `GET /order/:id`. A validação do identificador e a ausência de pedido são testadas no PUT.
- Cenários 27 a 32 cobrem status, revogação, CSRF, proprietário, operadores, campos extras e ausência de escrita em recusas. Os cenários 33 a 40 usam as suítes existentes e a integração local.
- `node --test`, `yarn test`, `yarn lint`, `yarn build` e `git diff --check` em ambos os repositórios passaram. O build usou diretório temporário e manteve o aviso de chunk acima de 500 kB. O arquivo JavaScript principal teve o mesmo SHA-256 antes e depois. O Back-End não possui etapa de build.
- O Biome 2.5.9 não inicia com a chave preexistente `schema`. Com cópia temporária usando `$schema`, `pnpm exec biome check` aprovou os quatro arquivos JavaScript desta etapa. A configuração do projeto foi preservada.
- Uma verificação adicional no MongoDB com sete documentos fictícios em `$documents` e o filtro capturado do controller selecionou apenas o UUID escalar correto. Nenhum documento desse ensaio foi gravado.

### Integração local

O Vite existente em 5173 não tinha `VITE_API_BASE_URL`. A validação usou Chrome headless com perfil isolado, Vite em `http://localhost:5174` e API em `http://localhost:3002`. A origem permitida e a base da API foram definidas nos processos de teste. O PostgreSQL e o MongoDB locais eram reais.

1. Quatro contas fictícias independentes fizeram login pela interface. A começou com lista vazia. O carrinho e o formulário de checkout reais enviaram o pedido após simulação da intenção e da confirmação Stripe no navegador. A API persistiu o pedido de A. Não houve operação financeira.
2. B viu lista vazia, enviou os dados de A pelo cliente Axios e recebeu 201 com a própria identidade. A e B viram somente os respectivos pedidos. Manipular a query não mudou o resultado. O PUT foi negado ao dono e a outro cliente.
3. O painel administrativo exibiu ambos, a troca de proprietário recebeu 400 e o seletor de status atualizou o pedido de A no MongoDB. O segundo administrador viu os pedidos, perdeu a permissão no PostgreSQL durante a sessão, recebeu 200 com `[]` e 403 no PUT. A interface saiu do painel e o pedido de B permaneceu intacto. O logout funcionou.
4. Na primeira execução, o teste aceitou 403 como sucesso no Axios, impedindo a reação normal da interface. A repetição com o tratamento padrão de erro passou integralmente. As duas execuções removeram exclusivamente suas quatro contas e seus dois pedidos cada, com zero registros de teste remanescentes.

## Limites e rollback

A revogação vale na próxima verificação de acesso. Dados já entregues não são retirados retroativamente. PostgreSQL e MongoDB não compartilham uma transação. Não há validação financeira, idempotência, nova transição de status, migration ou índice novo. A Stripe real não foi testada nesta etapa. Permanece o bloqueio de produção.

A base local anterior era `77ddd73` com mudanças e arquivos ainda não rastreados. O hash isolado não recompõe a FE-03.1. Preserve a árvore completa, inclusive segredos locais em armazenamento privado, sem versioná-los.

1. Em ambiente isolado, bloqueie o acesso à listagem antes de qualquer reversão. Restaurar a consulta antiga reabre a exposição entre usuários. Prefira corrigir a regressão mantendo a restrição.
2. A partir de uma cópia validada imediatamente anterior à BE-06, reverta em conjunto apenas as mudanças em `orderController.js`, `middlewares/admin.js` e no ID fictício do teste de sessão. Separe o teste novo e esta documentação na cópia. Preserve todas as demais alterações locais, especialmente as proteções da FE-03.1.
3. Não reverta dados, esquema, segredos, Front-End nem uploads. Rode as suítes, valide login, identidade, CSRF, revogação e separação de contas novamente. Mantenha a rota inacessível enquanto a separação não estiver garantida. Nenhum rollback foi executado.
