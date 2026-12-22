import { isObjectIdOrHexString } from "mongoose";
import * as Yup from "yup";
import { findCurrentAccess } from "../middlewares/admin.js";
import Category from "../models/category.js";
import Product from "../models/product.js";
import Order from "../schemas/Order.js";

const createSchema = Yup.object({
  products: Yup.array()
    .of(
      Yup.object({
        id: Yup.number().integer().required(),
        quantity: Yup.number().required(),
      }).required(),
    )
    .required(),
}).required();

const updateSchema = Yup.object({
  status: Yup.string().required(),
})
  .exact()
  .required();

function internalError(response) {
  return response.status(500).json({ error: "Internal server error" });
}

class OrderController {
  async store(request, response) {
    try {
      createSchema.validateSync(request.body, {
        abortEarly: false,
        strict: true,
      });
    } catch (err) {
      return response.status(400).json({ error: err.errors });
    }

    const { userId, userName } = request;
    const { products } = request.body;

    try {
      if (!(await findCurrentAccess(userId))) {
        return response.status(401).json({ error: "Unauthorized" });
      }

      const catalog = await Product.findAll({
        where: { id: products.map(({ id }) => id) },
        include: { model: Category, as: "category", attributes: ["name"] },
      });

      const order = await Order.create({
        user: { id: userId, name: userName },
        products: catalog.map((product) => ({
          id: product.id,
          name: product.name,
          price: product.price,
          url: product.url,
          category: product.category.name,
          quantity: products.find(({ id }) => id === product.id).quantity,
        })),
        status: "Pedido Realizado",
      });

      return response.status(201).json(order);
    } catch {
      return internalError(response);
    }
  }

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
        { _id: id },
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

      const orders = await Order.find(filter);
      return response.status(200).json(orders);
    } catch {
      return internalError(response);
    }
  }
}

export default new OrderController();
