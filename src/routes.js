// Validate the session configuration before initializing external clients.
import "./config/auth.js";
import { Router } from "express";
import multer from "multer";
import categoryController from "./app/controllers/categoryController.js";
import {
  byAttempt,
  clientSecret,
  listCheckouts,
  showCheckout,
} from "./app/controllers/checkoutController.js";
import OrderController from "./app/controllers/orderController.js";
import productController from "./app/controllers/productController.js";
import CreatePaymentIntentController from "./app/controllers/Stripe/CreatePaymentIntentController.js";
import sessionsController from "./app/controllers/sessionsController.js";
import userController from "./app/controllers/userController.js";
import adminMiddleware from "./app/middlewares/admin.js";
import authMiddleware from "./app/middlewares/auth.js";
import checkout, { limitCheckout } from "./app/middlewares/checkout.js";
import csrfMiddleware, { csrfOrigin } from "./app/middlewares/csrf.js";
import multerConfig from "./config/multer.cjs";

const routes = new Router();

const upload = multer(multerConfig);

routes.get("/sessions/csrf", csrfOrigin, sessionsController.csrf);
routes.post("/users", csrfMiddleware, userController.store);
routes.post("/sessions", csrfMiddleware, sessionsController.store);
routes.delete("/sessions", csrfMiddleware, sessionsController.destroy);
routes.get("/products", productController.index);
routes.get("/categories", categoryController.index);

routes.use(authMiddleware, csrfMiddleware);
routes.get("/sessions/me", sessionsController.show);
routes.post(
  "/products",
  adminMiddleware,
  upload.single("file"),
  productController.store,
);
routes.put(
  "/products/:id",
  adminMiddleware,
  upload.single("file"),
  productController.update,
);
routes.get("/products", productController.index);

routes.post(
  "/categories",
  adminMiddleware,
  upload.single("file"),
  categoryController.store,
);
routes.put(
  "/categories/:id",
  adminMiddleware,
  upload.single("file"),
  categoryController.update,
);
routes.get("/categories", categoryController.index);

routes.post("/order", (_request, response) =>
  response
    .status(410)
    .json({ error: "Order creation is handled by payment confirmation" }),
);
const limitReads = limitCheckout("read", 90);
routes.get("/checkouts", limitCheckout("list", 20), listCheckouts);
routes.get("/checkouts/by-attempt", limitReads, byAttempt);
routes.get("/checkouts/:checkoutId", limitReads, showCheckout);
routes.post(
  "/checkouts/:checkoutId/client-secret",
  limitCheckout("secret", 6),
  clientSecret,
);
routes.get("/order", OrderController.index);
routes.put("/order/:id", adminMiddleware, OrderController.update);

routes.post(
  "/create-payment-intent",
  limitCheckout("create", 30),
  checkout,
  CreatePaymentIntentController.store,
);

export default routes;
