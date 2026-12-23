import { isObjectIdOrHexString } from "mongoose";
import * as Yup from "yup";
import { findCurrentAccess } from "../middlewares/admin.js";
import Order from "../schemas/order.js";

export const operationalOrders = {
  $or: [
    {
      checkoutId: { $exists: false },
      snapshot: { $exists: false },
      payment: { $exists: false },
    },
    { "payment.financialStatus": "confirmed", checkoutId: { $type: "string" } },
  ],
};

function presentOrder(document) {
  const order = document.toObject ? document.toObject() : document;
  if (!order.checkoutId) return order;
  const { _id, user, status, createdAt, updatedAt, snapshot, payment } = order;
  return {
    _id,
    user,
    status,
    createdAt,
    updatedAt,
    amountCents: snapshot.amountCents,
    currency: snapshot.currency,
    financialStatus: payment.financialStatus,
    products: snapshot.products.map(({ unitPriceCents, ...line }) => ({
      ...line,
      price: String(unitPriceCents),
    })),
  };
}

const updateSchema = Yup.object({
  status: Yup.string()
    .oneOf([
      "Pedido Realizado",
      "Pedido pronto",
      "Pedido à caminho",
      "Pedido cancelado",
      "Entregue",
    ])
    .required(),
})
  .exact()
  .required();

function internalError(response) {
  return response.status(500).json({ error: "Internal server error" });
}

class OrderController {
  async update(request, response) {
    const { id } = request.params;
    if (!isObjectIdOrHexString(id)) {
      return response.status(400).json({ error: "Invalid order id" });
    }

    try {
      updateSchema.validateSync(request.body, {
        abortEarly: false,
        strict: true,
      });
    } catch (err) {
      return response.status(400).json({ error: err.errors });
    }

    try {
      const result = await Order.updateOne(
        { _id: id, ...operationalOrders },
        { $set: { status: request.body.status } },
      );
      if (result.matchedCount === 0) {
        return response.status(404).json({ error: "Order not found" });
      }
      return response.status(200).json({ message: "Status update Succefully" });
    } catch {
      return internalError(response);
    }
  }

  async index(request, response) {
    response.set("Cache-Control", "no-store");
    try {
      const user = await findCurrentAccess(request.userId);
      if (!user) {
        return response.status(401).json({ error: "Unauthorized" });
      }

      const filter =
        user.admin === true
          ? {}
          : {
              "user.id": request.userId,
              // Equality alone also matches arrays containing the UUID.
              $expr: { $eq: [{ $type: "$user.id" }, "string"] },
            };

      const orders = await Order.find({ ...filter, ...operationalOrders });
      return response.status(200).json(orders.map(presentOrder));
    } catch {
      return internalError(response);
    }
  }
}

export default new OrderController();
