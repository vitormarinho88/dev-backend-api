import mongoose from "mongoose";
import { attemptPattern } from "../services/checkoutFingerprint.js";

const { Schema } = mongoose;
const requiredString = { type: String, required: true };
const positive = {
  type: Number,
  required: true,
  min: 1,
  validate: Number.isSafeInteger,
};
const product = {
  id: positive,
  name: requiredString,
  category: requiredString,
  quantity: positive,
  url: requiredString,
};
const snapshot = new Schema(
  {
    version: { type: Number, required: true, enum: [1] },
    currency: { type: String, required: true, enum: ["brl"] },
    amountCents: { ...positive, min: 50, max: 99_999_999 },
    createdAt: { type: Date, required: true },
    products: {
      type: [
        new Schema(
          { ...product, unitPriceCents: positive, subtotalCents: positive },
          { _id: false },
        ),
      ],
      required: true,
      validate: (lines) => lines.length > 0 && lines.length <= 1000,
    },
  },
  { _id: false },
);

export const pendingStates = [
  "associated",
  "awaiting_payment",
  "processing",
  "attempt_failed",
];
const payment = new Schema(
  {
    provider: { type: String, required: true, enum: ["stripe"] },
    livemode: { type: Boolean, required: true },
    paymentIntentId: String,
    financialStatus: {
      type: String,
      required: true,
      enum: [
        "initiated",
        "reserved",
        "creating",
        "reconciliation_required",
        "association_uncertain",
        ...pendingStates,
        "canceled",
        "inconsistent",
        "confirmed",
      ],
    },
    revision: { type: Number, default: 0 },
    lastEventId: String,
    issue: String,
    confirmedAt: Date,
    amountReceivedCents: { ...positive, required: false },
  },
  { _id: false },
);

const attempt = new Schema(
  {
    id: { ...requiredString, match: attemptPattern },
    fingerprintVersion: { type: Number, required: true, enum: [1] },
    fingerprint: { ...requiredString, match: /^[0-9a-f]{64}$/ },
    stripeParamsVersion: { type: Number, required: true, enum: [1] },
    stripeIdempotencyKey: requiredString,
    stripeContext: requiredString,
  },
  { _id: false },
);

const recovery = new Schema(
  {
    leaseToken: String,
    leaseUntil: Date,
    leaseGeneration: { type: Number, default: 0 },
    firstDispatchAt: Date,
    dispatchCount: { type: Number, default: 0 },
    nextRetryAt: Date,
    retryCount: { type: Number, default: 0 },
    issue: String,
  },
  { _id: false },
);

const orderSchema = new Schema(
  {
    user: {
      id: { ...requiredString, immutable: true },
      name: { ...requiredString, immutable: true },
    },
    // Only historical orders store top-level products. New orders use the snapshot.
    products: {
      type: [{ ...product, price: requiredString }],
      default: undefined,
    },
    status: String,
    checkoutId: { ...requiredString, immutable: true },
    snapshot: { type: snapshot, required: true, immutable: true },
    attempt: { type: attempt, required: true, immutable: true },
    recovery: { type: recovery, required: true },
    payment: { type: payment, required: true },
  },
  {
    timestamps: true,
    autoIndex: false,
    autoCreate: false,
    writeConcern: { w: "majority", j: true },
  },
);

// Prevent nested writes and replacements that bypass parent-path immutability.
orderSchema.pre("save", function () {
  if (!this.isNew) throw new Error("Use conditional order updates");
});
orderSchema.pre("bulkWrite", () => {
  throw new Error("Use conditional order updates");
});
const mutableFields = new Set([
  "status",
  "updatedAt",
  "recovery.leaseToken",
  "recovery.leaseUntil",
  "recovery.leaseGeneration",
  "recovery.firstDispatchAt",
  "recovery.dispatchCount",
  "recovery.nextRetryAt",
  "recovery.retryCount",
  "recovery.issue",
  "payment.paymentIntentId",
  "payment.financialStatus",
  "payment.lastEventId",
  "payment.issue",
  "payment.confirmedAt",
  "payment.amountReceivedCents",
]);
orderSchema.pre(
  [
    "updateOne",
    "updateMany",
    "findOneAndUpdate",
    "replaceOne",
    "findOneAndReplace",
  ],
  function () {
    const update = this.getUpdate();
    if (
      this.getOptions().upsert ||
      Array.isArray(update) ||
      /replace/i.test(this.op)
    ) {
      throw new Error("Order replacement forbidden");
    }
    for (const [operator, values] of Object.entries(update)) {
      for (const path of Object.keys(values)) {
        if (operator === "$setOnInsert" && path === "createdAt") continue;
        const filter = this.getFilter();
        if (path.startsWith("payment.") || path.startsWith("recovery.")) {
          if (
            !filter.checkoutId ||
            !filter["payment.financialStatus"] ||
            !Number.isSafeInteger(filter["payment.revision"]) ||
            this.op !== "updateOne" ||
            update.$inc?.["payment.revision"] !== 1
          )
            throw new Error("Expected payment revision required");
        }
        if (
          path === "recovery.firstDispatchAt" &&
          (filter["payment.financialStatus"] !== "reserved" ||
            filter[path]?.$exists !== false)
        )
          throw new Error("Dispatch time already set");
        if (operator === "$inc" && path === "payment.revision") continue;
        if (operator !== "$set" || !mutableFields.has(path)) {
          throw new Error("Immutable order data");
        }

        if (
          path === "payment.paymentIntentId" &&
          this.getFilter()[path]?.$exists !== false
        ) {
          throw new Error("Payment already bound");
        }
      }
    }
  },
);

export default mongoose.models.Order || mongoose.model("Order", orderSchema);
