import { randomUUID } from 'node:crypto';
import * as Yup from 'yup';
import User from '../models/user.js';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import authConfig from '../../config/auth.js';
import { issueCsrfCookie, validCsrfCookie } from '../csrfToken.js';

const publicUserAttributes = ['id', 'name', 'email', 'admin'];

function preventCaching(response) {
  response.set({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    Expires: '0',
  });
}

function toPublicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    admin: user.admin,
  };
}


class SessionsController {
    csrf(request, response) {
      preventCaching(response);
      const csrfToken = validCsrfCookie(request)
        ?? issueCsrfCookie(response, request.cookies[authConfig.cookie.name]);
      return response.json({ csrfToken });
    }

    async store(request , response){
      preventCaching(response);

      const schema = Yup.object({
        email: Yup.string().email().required(),
        password:Yup.string().min(6).required(),
      });
 
      const isValid = await schema.isValid(request.body, 
        {abortEarly: false, strict: true});

      
        
      const invalidCredentials = () => {
        return response.status(400).json({error: 'E-mail ou senha inválidos.'});
      };




       if(!isValid){
         return invalidCredentials();
       }

      const { email, password } = request.body; 
     
      const existingUser = await User.findOne({
        where:{
            email,
        },
        attributes: [...publicUserAttributes, 'password_hash'],
      });

       if (!existingUser){
       return invalidCredentials();
      }

      const isPasswordCorrect = await bcrypt.compare(
        password,
        existingUser.password_hash,
      );
      

      if(!isPasswordCorrect){
       return invalidCredentials();
      }
     
      const options = { expiresIn: authConfig.expiresIn };
      // Distinguish two cookie logins by the same user within the same second.
      if (authConfig.mode === 'cookie') options.jwtid = randomUUID();
      const token = jwt.sign({
        id: existingUser.id, admin: existingUser.admin, name: existingUser.name,
      }, authConfig.secret, options);

      if (authConfig.mode === 'cookie') {
        response.cookie(authConfig.cookie.name, token, authConfig.cookie.options);
        issueCsrfCookie(response, token);
        return response.status(201).json(toPublicUser(existingUser));
      }

      return response.status(201).json({
        ...toPublicUser(existingUser),
        token,
      });
    }

    async show(request, response) {
      preventCaching(response);

      try {
        const user = await User.findByPk(request.userId, {
          attributes: publicUserAttributes,
        });

        if (!user) {
          return response.status(401).json({ error: 'Unauthorized' });
        }

        return response.status(200).json(toPublicUser(user));
      } catch {
        return response.status(500).json({ error: 'Internal server error' });
      }
    }

    destroy(request, response) {
      preventCaching(response);

      const clearOptions = { ...authConfig.cookie.options };
      delete clearOptions.maxAge;
      response.clearCookie(authConfig.cookie.name, clearOptions);
      if (authConfig.mode === 'cookie') {
        response.clearCookie(authConfig.csrf.cookieName, clearOptions);
      }
      return response.status(204).end();
    }
}

export default new SessionsController();
