import mongoose from "mongoose";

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
        if (operator === "$inc" && path === "payment.revision") continue;
        if (operator !== "$set" || !mutableFields.has(path)) {
          throw new Error("Immutable order data");
        }
        if (
          path.startsWith("payment.") &&
          (!this.getFilter().checkoutId ||
            !this.getFilter()["payment.financialStatus"] ||
            this.op !== "updateOne")
        ) {
          throw new Error("Payment transition requires expected state");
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
