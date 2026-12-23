import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    _id: { type: String, required: true, match: /^evt_[A-Za-z0-9]+$/ },
    type: { type: String, required: true },
    intentId: { type: String, required: true, match: /^pi_[A-Za-z0-9]+$/ },
    status: {
      type: String,
      enum: ["pending", "done", "review"],
      default: "pending",
    },
    attempts: { type: Number, default: 0 },
    nextRetryAt: { type: Date, default: Date.now },
    leaseToken: String,
    leaseUntil: Date,
  },
  {
    timestamps: true,
    autoIndex: false,
    autoCreate: false,
    collection: "payment_events",
    writeConcern: { w: "majority", j: true },
  },
);

export default mongoose.models.PaymentEvent ||
  mongoose.model("PaymentEvent", schema);
