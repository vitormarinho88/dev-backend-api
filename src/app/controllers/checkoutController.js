import { validate as isUuid } from "uuid";
import { findCurrentAccess } from "../middlewares/admin.js";
import Order from "../schemas/order.js";

export async function showCheckout(request, response) {
  response.set("Cache-Control", "no-store");
  const { checkoutId } = request.params;
  const missing = () =>
    response.status(404).json({ error: "Checkout not found" });
  if (!isUuid(checkoutId)) return missing();
  try {
    if (!(await findCurrentAccess(request.userId))) {
      return response.status(401).json({ error: "Unauthorized" });
    }
    const order = await Order.findOne({
      checkoutId,
      "user.id": request.userId,
      $expr: { $eq: [{ $type: "$user.id" }, "string"] },
    }).lean();
    if (!order) return missing();
    const { financialStatus } = order.payment;
    return response.json({
      checkoutId,
      financialStatus,
      amountCents: order.snapshot.amountCents,
      currency: order.snapshot.currency,
      orderId: financialStatus === "confirmed" ? order._id : null,
    });
  } catch {
    return response.status(500).json({ error: "Internal server error" });
  }
}
