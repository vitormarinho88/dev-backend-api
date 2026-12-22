# 🚀 Dev Backend API

API REST desenvolvida com **Node.js e Express**, criada com o objetivo de praticar e consolidar conceitos de desenvolvimento backend, arquitetura MVC, autenticação, validação de dados, integração com bancos de dados e organização de aplicações.

O projeto simula uma estrutura de e-commerce, contendo recursos para **usuários, produtos, categorias, sessões e pedidos**.

---

## 📌 Sobre o projeto

Este projeto faz parte da minha evolução nos estudos de desenvolvimento **Backend**.

Durante o desenvolvimento, estou aplicando conceitos importantes utilizados na construção de APIs, buscando manter uma estrutura organizada e com responsabilidades bem definidas entre as diferentes camadas da aplicação.

A API possui uma arquitetura baseada em **MVC (Model-View-Controller)** e utiliza **Docker** para executar os bancos de dados utilizados pelo projeto.

---

## 🛠️ Tecnologias utilizadas

* **Node.js**
* **Express.js**
* **JavaScript**
* **Sequelize**
* **PostgreSQL**
* **MongoDB**
* **Docker**
* **Yup**
* **JWT**
* **Insomnia**
* **pnpm**

---

## 🏗️ Arquitetura

O projeto utiliza uma organização baseada no padrão **MVC**, separando as principais responsabilidades da aplicação.

```text
src/
│
├── app/
│   ├── controllers/
│   │   ├── categoryController.js
│   │   ├── orderController.js
│   │   ├── productController.js
│   │   ├── sessionController.js
│   │   └── userController.js
│   │
│   ├── middlewares/
│   │   ├── admin.js
│   │   └── auth.js
│   │
│   ├── models/
│   │   ├── category.js
│   │   ├── product.js
│   │   └── user.js
│   │
│   └── schemas/
│       └── order.js
│
├── config/
│   ├── auth.js
│   ├── database.cjs
│   ├── fileRoutes.cjs
│   └── multer.cjs
│
├── database/
│   └── migrations/
│
├── app.js
├── routes.js
└── server.js
```

### Responsabilidade das principais camadas

**Controllers**
Responsáveis pela lógica das requisições e respostas da API.

**Models**
Representam as estruturas e informações persistidas nos bancos de dados.

**Middlewares**
Responsáveis por funcionalidades executadas durante o fluxo das requisições, como autenticação e autorização administrativa.

**Schemas**
Utilizados para validação e definição da estrutura dos dados recebidos pela API.

**Routes**
Definem os endpoints disponíveis e direcionam as requisições para seus respectivos controllers.

**Config**
Centraliza configurações importantes da aplicação, como banco de dados, autenticação e upload de arquivos.

---

## 🗄️ Banco de dados

O projeto trabalha com **dois bancos de dados**, executados através do **Docker**.

A utilização dos containers facilita a configuração do ambiente de desenvolvimento e permite trabalhar com os bancos de forma isolada da instalação principal do sistema.

A comunicação com o banco relacional é realizada utilizando **Sequelize**, incluindo estrutura de migrations para controle da evolução do banco.

---

## 🔐 Autenticação

O navegador envia o JWT HS256 exclusivamente pelo cookie HttpOnly `devgamers_session`. A sessão dura sete dias. O login devolve apenas `id`, `name`, `email` e `admin`. O servidor consulta o banco para autorizar operações administrativas.

Todas as escritas exigem a origem autorizada e o par de cookie e cabeçalho CSRF, inclusive cadastro, login e logout. O transporte Bearer foi removido na [FE-03.1](docs/security/FE-03.1-remove-legacy-bearer.md). Produção continua bloqueada.

---

## 📦 Recursos da API

Entre os principais recursos desenvolvidos estão:

### 👤 Usuários

* Cadastro de usuários
* Autenticação
* Controle de acesso

### 🔑 Sessão

* Login
* Identidade atual em `GET /sessions/me`
* Proteção CSRF e logout confirmado pelo servidor

### 📦 Produtos

* Cadastro
* Atualização
* Consulta
* Organização por categorias
* Upload e gerenciamento de imagens

### 🏷️ Categorias

* Cadastro
* Atualização
* Consulta

### 🛒 Pedidos

O projeto possui um fluxo para criação de pedidos, relacionando:

* Usuário
* Produtos
* Quantidade
* Valores
* Status do pedido

---

## 🧪 Testes da API

No Insomnia, ative a persistência de cookies, desative a autenticação por cabeçalho e envie `Origin: http://localhost:5173`. Obtenha `csrfToken` de `GET /sessions/csrf` antes do login. Use-o em `X-CSRF-Token` ao enviar `POST /sessions`. Consulte o token novamente após o login para as escritas autenticadas. Veja [o contrato e um exemplo](docs/security/FE-03.1-remove-legacy-bearer.md#contrato-http).

---

## 🐳 Docker

Os bancos de dados utilizados no projeto são executados através do Docker.

Exemplo de estrutura:

```text
Docker
│
├── Database 1
│
└── Database 2
```

Isso permite reproduzir o ambiente de desenvolvimento de maneira mais consistente e facilita o gerenciamento dos serviços necessários para a aplicação.

---

## ⚙️ Como executar o projeto

### 1. Clone o repositório

```bash
git clone https://github.com/vitormarinho88/dev-backend-api.git
```

Entre na pasta:

```bash
cd dev-backend-api
```

### 2. Instale as dependências

Utilizando pnpm:

```bash
pnpm install
```

### 3. Configure as variáveis de ambiente

Use [.env.example](.env.example) como modelo para um novo `.env` local. Preserve os valores existentes. Configure `NODE_ENV=development`, `CORS_ALLOWED_ORIGINS=http://localhost:5173`, uma chave Stripe de teste e dois segredos independentes. Gere `JWT_SECRET` com pelo menos 32 bytes aleatórios e `CSRF_SECRET` com outros 32 bytes codificados em base64url sem preenchimento. Nunca os inclua no Git.

Omita `AUTH_MODE`. O valor antigo `cookie` é aceito por compatibilidade. Qualquer outro valor, inclusive `bearer`, impede a inicialização.

### 4. Inicie os bancos de desenvolvimento

Inicie as instâncias locais do PostgreSQL (`dev-gamers`, porta 5432) e do MongoDB (`devbackend`, porta 27017). As conexões estão em `src/config/database.cjs` e `src/database/index.js`.

### 5. Confira as migrations

Em um banco de desenvolvimento novo, revise as migrations e aplique as necessárias com `pnpm exec sequelize-cli db:migrate`. A FE-03.1 não exige mudança de esquema.

### 6. Inicie a aplicação

```bash
pnpm dev
```

A API estará disponível em:

```text
http://localhost:3001
```

### Autenticação por sessão e testes

Consulte [a autenticação por cookie](docs/security/FE-02.1-cookie-auth.md), [a proteção CSRF](docs/security/FE-02.2-csrf-protection.md) e [a migração FE-03.1](docs/security/FE-03.1-remove-legacy-bearer.md). No Front-End, configure `VITE_API_BASE_URL=http://localhost:3001` e use a origem exata `http://localhost:5173`.

Execute os testes existentes com `node --test`.

---

## 📚 Principais conceitos praticados

Durante o desenvolvimento deste projeto, estou aprofundando conhecimentos em:

* Desenvolvimento de APIs REST
* Node.js
* Express
* Arquitetura MVC
* Middlewares
* Autenticação e autorização
* JWT
* Validação de dados
* Sequelize ORM
* Migrations
* PostgreSQL
* MongoDB
* Docker
* Upload de arquivos
* Relacionamento entre entidades
* Organização e separação de responsabilidades
* Testes de endpoints com Insomnia

---

## 🎯 Objetivo

O principal objetivo deste projeto é consolidar conhecimentos de **desenvolvimento backend** através da construção de uma aplicação completa, colocando em prática conceitos que fazem parte do desenvolvimento de APIs profissionais.

O projeto continua em desenvolvimento e novas funcionalidades poderão ser adicionadas conforme avanço nos estudos.

---

## 👨‍💻 Autor

**Vitor Marinho**

Desenvolvedor Front-End em evolução para **Full Stack**, atualmente aprofundando conhecimentos em desenvolvimento backend com Node.js, APIs REST, bancos de dados e arquitetura de aplicações.

### 🔗 Links

* GitHub: [@vitormarinho88](https://github.com/vitormarinho88)
* LinkedIn: [Vitor Marinho](https://www.linkedin.com/in/vitormarinho93/)

---

⭐ Se este projeto foi útil ou interessante para você, considere deixar uma estrela no repositório.
