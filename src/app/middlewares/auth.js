import jwt from 'jsonwebtoken';
import { validate as isValidUuid } from 'uuid';
import authConfig from '../../config/auth.js';

const authMiddleware = (request, response, next) => {
  const authorization = request.headers?.authorization;
  const cookieToken = request.cookies?.[authConfig.cookie.name];
  let token;

  if (authConfig.mode === 'cookie') {
    if (authorization !== undefined) {
      return response.status(401).json({ error: 'Token is invalid' });
    }

    token = cookieToken;
  } else {
    if (cookieToken !== undefined) {
      return response.status(401).json({ error: 'Token is invalid' });
    }

    if (typeof authorization !== 'string' || authorization.trim().length === 0) {
      return response.status(401).json({ error: 'Token not provided' });
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    if (!match) {
      return response.status(401).json({ error: 'Token is invalid' });
    }

    token = match[1];
  }

  if (typeof token !== 'string' || token.trim().length === 0) {
    return response.status(401).json({ error: 'Token not provided' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, authConfig.secret, {
      algorithms: ['HS256'],
    });
  } catch {
    return response.status(401).json({ error: 'Token is invalid' });
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    Array.isArray(decoded) ||
    !isValidUuid(decoded.id) ||
    typeof decoded.name !== 'string' ||
    typeof decoded.admin !== 'boolean' ||
    !Number.isSafeInteger(decoded.iat) ||
    decoded.iat > now ||
    !Number.isSafeInteger(decoded.exp) ||
    decoded.exp <= now ||
    decoded.exp <= decoded.iat
  ) {
    return response.status(401).json({ error: 'Token is invalid' });
  }

  request.userId = decoded.id;
  request.userName = decoded.name;
  request.userIsAdmin = decoded.admin;

  return next();
};

export default authMiddleware;
