# Repository Guidelines

## Project Structure

`src/server.js` starts the API and loads database connections. `src/app.js` configures Express. Register endpoints in `src/routes.js` and place protected routes after `routes.use(authMiddleware, csrfMiddleware)`.

Under `src/app/`, put request handlers in `controllers/` and shared request checks in `middlewares/`. Sequelize models in `models/` represent PostgreSQL users, products, and categories. The Mongoose schema in `schemas/order.js` defines MongoDB orders. Multer stores product and category images in `uploads/`.

## Local Setup and Commands

1. Run `pnpm install` with the pnpm version pinned in `package.json`.
2. Create a local `.env` using `.env.example`. Set `JWT_SECRET` to at least 32 random bytes and add a Stripe test key as `STRIPE_SECRET_KEY`. Keep secrets out of Git.
3. Start PostgreSQL and MongoDB. Check the connection settings in `src/config/database.cjs` and `src/database/index.js` respectively. Both files specify local connections directly.
4. Run `pnpm exec sequelize-cli db:migrate` to apply PostgreSQL migrations.
5. Run `pnpm dev` to start Node in watch mode at `http://localhost:3001`. No build step is required.

## Coding Style and Naming

Use ES modules with explicit `.js` extensions for local imports. Keep CommonJS configuration and migrations in `.cjs` files. Use two-space indentation and double quotes.

Run `pnpm exec biome check <file>` to check formatting, lint rules, and import order. Biome currently stops before checking files because `biome.json` uses the unrecognized key `schema`. The correct key is `$schema`.

Use camelCase controller filenames such as `productController.js`. Name migrations like `src/database/migrations/20260831192652-create-products-table.cjs`.

## Testing Guidelines

Run `node --test` for the full suite or `node --test test/userController.test.js` for one file. Use `node:test` and `node:assert/strict` in `test/<module>.test.js`. Cover successful requests and relevant validation or authorization failures. Restore stubbed model methods in `afterEach`. No coverage threshold is configured.

## Commits and Pull Requests

History includes short Portuguese and English subjects, sometimes prefixed with `commit:`. Name the affected feature and behavior, for example `Valida o token CSRF no logout`.

In pull requests, summarize the change, link related issues, and list tests run. Flag migrations or new environment variables. For API changes, include a sample request and expected response.
