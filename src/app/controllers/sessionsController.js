import * as Yup from 'yup';
import User from '../models/user.js';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import authConfig from '../../config/auth.js';


class SessionsController {
    async store(request , response){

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
     
     const token = jwt.sign({id: existingUser.id , admin: existingUser.admin, name:existingUser.name, } , authConfig.secret,
      {expiresIn: authConfig.expiresIn,});


      return response.status(201).json({
        id: existingUser.id,
        name: existingUser.name,
        email: existingUser.email,
        admin: existingUser.admin,
        token,
      });
    }
}

export default new SessionsController();
