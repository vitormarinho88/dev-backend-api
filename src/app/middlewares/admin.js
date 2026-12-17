import User from '../models/user.js';

const forbidden = (response) => response.status(403).json({ error: 'Forbidden' });

const adminMiddleware = async (request, response, next) => {
  if (typeof request.userId !== 'string' || request.userId.length === 0) {
    return forbidden(response);
  }

  let user;
  try {
    user = await User.findByPk(request.userId, {
      attributes: ['id', 'admin'],
    });
  } catch {
    return response.status(500).json({ error: 'Internal server error' });
  }

  if (!user || user.admin !== true) {
    return forbidden(response);
  }

  return next();
};

export default adminMiddleware;
