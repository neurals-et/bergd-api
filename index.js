#!/usr/bin/env node
/**
 * Bergd API: Universal Ethiopian Banking & Mobile Money Gateway
 *
 * REST engine over Telebirr and Commercial Bank of Ethiopia (CBE):
 * send money, recipient verification, account balances, and receipt
 * verification over standard JSON HTTP.
 *
 * Runs self-hosted as-is, and is deployment-configurable for production:
 *
 *   node index.js                                   # default: 127.0.0.1:3889 (caller token required)
 *   BERGD_PORT=8080 node index.js                  # custom port
 *   RATE_LIMIT_PER_MINUTE=60 node index.js         # rate limiting
 *   BERGD_CORS_ORIGINS=https://app.example.com node index.js
 */
import { startServer } from "./src/server.js"
import { log } from "./src/core/log.js"
import { loadConfig, loadEnv } from "./src/core/config.js"

loadEnv()
const cfg = loadConfig()
const portFrom = (v) => {
  const n = parseInt(v ?? "", 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

const PORT =
  portFrom(process.env.BERGD_PORT) ??
  portFrom(process.env.BERGD_API_PORT) ??
  portFrom(process.env.TELEBIRR_API_PORT) ??
  portFrom(process.env.PORT) ??
  portFrom(cfg.port) ??
  3889

const HOST =
  process.env.BERGD_HOST ||
  process.env.BERGD_API_HOST ||
  process.env.TELEBIRR_API_HOST ||
  cfg.host ||
  "127.0.0.1"

const server = await startServer({ port: PORT, host: HOST })

// Graceful shutdown
const shutdown = (signal) => {
  log.info(`${signal} received: shutting down Bergd API gracefully...`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on("SIGINT", () => shutdown("SIGINT"))
process.on("SIGTERM", () => shutdown("SIGTERM"))
