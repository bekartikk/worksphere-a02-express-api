import dotenv from "dotenv";

dotenv.config();

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.API_PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? "",
  corsOrigin: process.env.CORS_ORIGIN ?? "http://localhost:3000"
};

if (!Number.isInteger(env.port) || env.port < 1 || env.port > 65535) {
  throw new Error("API_PORT must be a valid TCP port");
}