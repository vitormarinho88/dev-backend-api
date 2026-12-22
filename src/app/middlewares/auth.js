import jwt from "jsonwebtoken";
import { validate as isValidUuid, version as uuidVersion } from "uuid";
import authConfig from "../../config/auth.js";

const authMiddleware = (request, response, next) => {
  if (request.headers?.authorization !== undefined) {
    return response.status(401).json({ error: "Token is invalid" });
  }

  const token = request.cookies?.[authConfig.cookie.name];
  if (typeof token !== "string" || token.trim().length === 0) {
    return response.status(401).json({ error: "Token not provided" });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, authConfig.secret, {
      algorithms: ["HS256"],
    });
  } catch {
    return response.status(401).json({ error: "Token is invalid" });
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded) ||
    !isValidUuid(decoded.id) ||
    // Cookie sessions use randomUUID(). Legacy header tokens lack this claim.
    !isValidUuid(decoded.jti) ||
    uuidVersion(decoded.jti) !== 4 ||
    typeof decoded.name !== "string" ||
    typeof decoded.admin !== "boolean" ||
    !Number.isSafeInteger(decoded.iat) ||
    decoded.iat > now ||
    !Number.isSafeInteger(decoded.exp) ||
    decoded.exp <= now ||
    decoded.exp <= decoded.iat
  ) {
    return response.status(401).json({ error: "Token is invalid" });
  }

  request.userId = decoded.id;
  request.userName = decoded.name;
  request.userIsAdmin = decoded.admin;

  return next();
};

export default authMiddleware;
