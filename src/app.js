import express from 'express';
import cookieParser from 'cookie-parser';
import routes from './routes.js';
import fileRouteConfig from './config/fileRoutes.cjs';
import corsMiddleware from './config/cors.js';

const app = express();

app.use(corsMiddleware);
app.use(cookieParser());

app.use(express.json()); // primeiro: prepara req.body      
app.use(express.urlencoded({extended:true}));
app.use('/product-file', fileRouteConfig);
app.use('/category-file', fileRouteConfig);

app.use(routes);  // depois: rotas que dependem de req.body

export default app;   




