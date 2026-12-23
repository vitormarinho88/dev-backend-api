import Category from "../models/category.js";
import Product from "../models/product.js";

const maxCartLines = 1000;
const maxPostgresInteger = 2_147_483_647;
const minAmountCents = 50;
const maxAmountCents = 99_999_999;

export class InvalidCartError extends Error {}

export function parseCart(products) {
  if (
    !Array.isArray(products) ||
    !products.length ||
    products.length > maxCartLines
  ) {
    throw new InvalidCartError();
  }

  const quantities = new Map();
  let units = 0;
  for (const item of products) {
    const { id, quantity } = item ?? {};
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      id > maxPostgresInteger ||
      quantities.has(id) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      // Every valid unit costs at least one cent.
      quantity > maxAmountCents - units
    ) {
      throw new InvalidCartError();
    }
    quantities.set(id, quantity);
    units += quantity;
  }
  return quantities;
}

export async function priceCart(quantities) {
  const catalog = await Product.findAll({
    where: { id: [...quantities.keys()] },
    include: { model: Category, as: "category", attributes: ["name"] },
  });

  const byId = new Map(catalog.map((product) => [product.id, product]));
  if (
    byId.size !== catalog.length ||
    catalog.some(({ id }) => !quantities.has(id))
  ) {
    throw new Error("Unexpected catalog result");
  }
  if (byId.size !== quantities.size) {
    throw new InvalidCartError();
  }

  const products = [];
  let total = 0n;
  for (const [id, quantity] of quantities) {
    const product = byId.get(id);
    const { price, name, url, category } = product;
    // PostgreSQL stores BRL cents. These descriptive fields are required by Order.
    if (
      !Number.isSafeInteger(price) ||
      price < 1 ||
      price > maxPostgresInteger ||
      !name ||
      !url ||
      !category?.name
    ) {
      throw new Error("Invalid catalog data");
    }

    const subtotal = BigInt(price) * BigInt(quantity);
    total += subtotal;
    if (total > maxAmountCents) {
      throw new InvalidCartError();
    }
    products.push({
      id,
      name,
      price,
      url,
      category: category.name,
      quantity,
      subtotalCents: Number(subtotal),
    });
  }
  if (total < minAmountCents) {
    throw new InvalidCartError();
  }
  return { products, amountCents: Number(total) };
}
