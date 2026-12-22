import {
  InvalidCartError,
  parseCart,
  priceCart,
} from "../services/cartPricing.js";
import { findCurrentAccess } from "./admin.js";

export default async function checkout(request, response, next) {
  try {
    const quantities = parseCart(request.body?.products);
    if (!(await findCurrentAccess(request.userId))) {
      return response.status(401).json({ error: "Unauthorized" });
    }
    request.checkout = await priceCart(quantities);
  } catch (error) {
    if (error instanceof InvalidCartError) {
      return response.status(400).json({ error: "Invalid cart" });
    }
    return response.status(500).json({ error: "Internal server error" });
  }
  return next();
}
