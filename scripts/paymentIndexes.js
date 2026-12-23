import mongoose from "mongoose";
import { createPaymentIndexes } from "../src/app/services/paymentIndexes.js";
import { mongoUri } from "../src/config/mongo.js";

try {
  await mongoose.connect(mongoUri);
  await createPaymentIndexes();
  console.log("Payment indexes verified");
} catch {
  console.error(
    "Payment indexes unavailable. Check MongoDB and existing data.",
  );
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
