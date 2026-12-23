import { requirePaymentIndexes } from "./app/services/paymentIndexes.js";
import app from "./app.js";
import { stripe } from "./config/stripe.js";
import database from "./database/index.js";

await database.mongooseConnection;
try {
  if (!stripe) throw new Error("Payment configuration missing");
  await requirePaymentIndexes();
} catch {
  console.warn(
    "Payments unavailable. Check Stripe test configuration and MongoDB indexes.",
  );
}
app.listen(3001, () => console.log("Application is running at port 3001"));
