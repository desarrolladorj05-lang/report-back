import { registerAs } from "@nestjs/config";
import { createHmac } from "node:crypto";
export const appConfig = registerAs("app", () => ({
  auth: {
    JWT_SECRET: process.env.JWT_SECRET!,
    JWT_EXPIRATION: process.env.JWT_EXPIRATION || "1h",
    JWT_REFRESH_SECRET:
      process.env.JWT_REFRESH_SECRET ||
      createHmac("sha256", process.env.JWT_SECRET || "")
        .update("report-back-refresh-token-v1")
        .digest("hex"),
    JWT_REFRESH_EXPIRATION: process.env.JWT_REFRESH_EXPIRATION || "7d",
  },
}));
