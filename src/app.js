import cookieParser from "cookie-parser";
import express from "express";
import { stripeWebhook } from "./app/controllers/Stripe/stripeWebhookController.js";
import corsMiddleware from "./config/cors.js";
import fileRouteConfig from "./config/fileRoutes.cjs";
import routes from "./routes.js";

const app = express();

app.use(
  ["/webhooks/stripe", "/create-payment-intent", "/checkouts", "/order"],
  (_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  },
);
app.post(
  "/webhooks/stripe",
  express.raw({ type: "application/json", inflate: false }),
  stripeWebhook,
  (error, _request, response, _next) => {
    return response.sendStatus(error.status === 413 ? 413 : 400);
  },
);

app.use(corsMiddleware);
app.use(cookieParser());

app.use(express.json()); // primeiro: prepara req.body
app.use(express.urlencoded({ extended: true }));
// Keep malformed checkout bodies out of Express's development error pages.
app.use(
  ["/order", "/create-payment-intent", "/checkouts"],
  (error, request, response, next) => {
    if (
      request.method !== "POST" ||
      !(error.status >= 400 && error.status < 500)
    ) {
      return next(error);
    }
    return response.status(error.status).json({ error: "Invalid cart" });
  },
);
app.use("/product-file", fileRouteConfig);
app.use("/category-file", fileRouteConfig);

app.use(routes); // depois: rotas que dependem de req.body

export default app;
