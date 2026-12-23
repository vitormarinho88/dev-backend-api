import mongoose from "mongoose";
import { Sequelize } from "sequelize";
import Category from "../app/models/category.js";
import Product from "../app/models/product.js";
import User from "../app/models/user.js";
import databaseConfig from "../config/database.cjs";
import { mongoUri } from "../config/mongo.js";

const models = [User, Product, Category];

class Database {
  constructor() {
    this.init();
    this.mongo();
  }

  init() {
    this.connection = new Sequelize(databaseConfig);
    for (const model of models) model.init(this.connection);
    for (const model of models) model.associate?.(this.connection.models);
  }

  mongo() {
    this.mongooseConnection = mongoose.connect(mongoUri);
  }
}

export default new Database();
