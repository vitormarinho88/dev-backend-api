import mongoose from "mongoose";
import { createPaymentIndexes } from "../src/app/services/paymentIndexes.js";
import { mongoUri } from "../src/config/mongo.js";

try {
  await mongoose.connect(mongoUri);
  const orders = mongoose.connection.collection("orders");
  const invalid = await orders.findOne(
    {
      attempt: { $exists: true },
      $expr: {
        $or: [
          { $ne: [{ $type: "$attempt.id" }, "string"] },
          { $ne: [{ $type: "$user.id" }, "string"] },
        ],
      },
    },
    { projection: { _id: 1 } },
  );
  if (invalid) throw new Error("Invalid attempt");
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
