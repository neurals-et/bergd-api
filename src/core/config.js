/**
 * Bergd API: Core Configuration Manager
 *
 * Resolves configuration from environment variables and JSON config files.
 * Priority:
 *   1. BERGD_CONFIG_PATH
 *   2. ~/.config/bergd/config.json
 *   3. ./config.json (current working directory)
 *   4. TELEBIRR_CONFIG_PATH
 *   5. ~/.config/telebirr/config.json
 */

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { log } from "./log.js"

const HOME = os.homedir()
const CONFIG_FILENAME = "config.json"
const BERGD_CONFIG_PATH = path.join(HOME, ".config", "bergd", CONFIG_FILENAME)
const TELEBIRR_CONFIG_PATH = path.join(HOME, ".config", "telebirr", CONFIG_FILENAME)

/**
 * Load .env and .env.local into process.env automatically without external dependencies.
 * Uses native process.loadEnvFile (Node.js >= 20.6) with zero-dependency fallback.
 */
export function loadEnv(explicitPath = null) {
  const candidates = [
    explicitPath,
    process.env.BERGD_ENV_PATH,
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), ".env.local"),
  ].filter(Boolean)

  for (const envPath of candidates) {
    try {
      if (fs.existsSync(envPath)) {
        if (typeof process.loadEnvFile === "function") {
          process.loadEnvFile(envPath)
        } else {
          const content = fs.readFileSync(envPath, "utf8")
          for (const rawLine of content.split(/\r?\n/)) {
            const line = rawLine.trim()
            if (!line || line.startsWith("#")) continue
            const eqIdx = line.indexOf("=")
            if (eqIdx === -1) continue
            const key = line.slice(0, eqIdx).trim()
            let val = line.slice(eqIdx + 1).trim()
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1)
            }
            if (process.env[key] === undefined) {
              process.env[key] = val
            }
          }
        }
      }
    } catch {}
  }
}

// Automatically load .env into environment on module evaluation
loadEnv()

function candidatePaths() {
  const list = []
  if (process.env.BERGD_CONFIG_PATH) list.push(path.resolve(process.env.BERGD_CONFIG_PATH))
  list.push(BERGD_CONFIG_PATH)
  list.push(path.resolve(process.cwd(), CONFIG_FILENAME))
  if (process.env.TELEBIRR_CONFIG_PATH) list.push(path.resolve(process.env.TELEBIRR_CONFIG_PATH))
  list.push(TELEBIRR_CONFIG_PATH)
  return list
}

const CBE_TUI_CANDIDATES = [
  path.join(HOME, ".cbe_config.json"),
  path.join(HOME, ".config", "cbe", "config.json"),
]
const CBE_TUI_FIELDS = {
  phone: ["phone_number", "phoneNumber", "phone"],
  deviceId: ["device_id", "deviceId"],
  deviceModel: ["device_model", "deviceModel"],
  accountNumber: ["account_number", "accountNumber"],
  accessToken: ["access_token", "accessToken"],
  tokenIssuedAt: ["token_issued_at", "tokenIssuedAt"],
  tokenExpiresIn: ["token_expires_in", "tokenExpiresIn"],
  twoFactorToken: ["two_factor_token", "twoFactorToken"],
  twoFactorValidTo: ["two_factor_valid_to", "twoFactorValidTo"],
  refreshToken: ["refresh_token", "refreshToken"],
  refreshTokenIssuedAt: ["refresh_token_issued_at", "refreshTokenIssuedAt"],
  refreshTokenExpiresIn: ["refresh_token_expires_in", "refreshTokenExpiresIn"],
  appId: ["app_id", "appId"],
  appVersion: ["app_version", "appVersion"],
  handshakeId: ["handshake_id", "handshakeId"],
  apiBase: ["api_base", "apiBase"],
  fullName: ["full_name", "fullName"],
  customerId: ["customer_id", "customerId"],
  loanProductType: ["loan_product_type", "loanProductType"],
}
const MISSING_FILE_CACHE_TTL_MS = 5_000

let _configPath = null
let _rawFileCache = null
const _jsonFileCache = new Map() // path -> { mtimeMs, size, checkedAt, data }

function readJsonCached(filePath, { warnOnError = false } = {}) {
  const now = Date.now()
  const cached = _jsonFileCache.get(filePath)
  try {
    const stat = fs.statSync(filePath)
    if (
      cached &&
      cached.data !== null &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.data
    }
    const raw = fs.readFileSync(filePath, "utf8").trim()
    const parsed = raw ? JSON.parse(raw) : {}
    _jsonFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now, data: parsed })
    return parsed
  } catch (err) {
    if (err?.code === "ENOENT") {
      _jsonFileCache.set(filePath, { mtimeMs: -1, size: -1, checkedAt: now, data: null })
      return null
    }
    if (warnOnError) {
      log.warn(`Could not read config at ${filePath}:`, err.message)
    }
    return null
  }
}

export function clearConfigCache() {
  _configPath = null
  _rawFileCache = null
  _jsonFileCache.clear()
}

export function configFilePath() {
  if (process.env.BERGD_CONFIG_PATH) {
    return path.resolve(process.env.BERGD_CONFIG_PATH)
  }
  if (process.env.TELEBIRR_CONFIG_PATH) {
    return path.resolve(process.env.TELEBIRR_CONFIG_PATH)
  }
  if (_configPath) return _configPath
  for (const p of candidatePaths()) {
    try {
      if (fs.existsSync(p)) {
        _configPath = p
        return p
      }
    } catch {}
  }
  _configPath = BERGD_CONFIG_PATH
  return _configPath
}

export function loadConfig() {
  let fileCfg = {}
  const targetPath = configFilePath()
  try {
    const stat = fs.statSync(targetPath)
    if (
      _rawFileCache &&
      _rawFileCache.path === targetPath &&
      _rawFileCache.mtimeMs === stat.mtimeMs &&
      _rawFileCache.size === stat.size
    ) {
      fileCfg = structuredClone(_rawFileCache.data)
    } else {
      const raw = fs.readFileSync(targetPath, "utf8").trim()
      const parsed = raw ? JSON.parse(raw) : {}
      _rawFileCache = { path: targetPath, mtimeMs: stat.mtimeMs, size: stat.size, data: parsed }
      fileCfg = structuredClone(parsed)
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      _rawFileCache = null
    } else {
      log.warn(`Could not read config at ${targetPath}:`, err.message)
    }
  }

  // Ensure providers dictionary exists
  fileCfg.providers = fileCfg.providers || {}
  fileCfg.providers.telebirr = fileCfg.providers.telebirr || {}
  fileCfg.providers.cbe = fileCfg.providers.cbe || {}

  // Merge CBE TUI config defaults (camelCase, plus legacy snake_case) only when
  // the server config has not set the field. Explicit nulls/empty strings in
  // bergd config must win so a cleared session is not resurrected from
  // ~/.config/cbe/config.json on every load.
  const pick = (obj, ...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key]
    }
    return undefined
  }
  const now = Date.now()
  for (const cbePath of CBE_TUI_CANDIDATES) {
    const cached = _jsonFileCache.get(cbePath)
    if (cached && cached.data === null && now - cached.checkedAt < MISSING_FILE_CACHE_TTL_MS) {
      continue
    }
    const parsed = readJsonCached(cbePath)
    if (!parsed) continue
    const target = fileCfg.providers.cbe
    for (const [field, aliases] of Object.entries(CBE_TUI_FIELDS)) {
      const value = pick(parsed, ...aliases)
      if (value !== undefined && target[field] === undefined) target[field] = value
    }
  }

  // Merge legacy root keys into providers.telebirr if not already set
  if (fileCfg.token && !fileCfg.providers.telebirr.token) {
    fileCfg.providers.telebirr.token = fileCfg.token
  }
  if (fileCfg.phone && !fileCfg.providers.telebirr.phone) {
    fileCfg.providers.telebirr.phone = fileCfg.phone
  }
  if (fileCfg.deviceId && !fileCfg.providers.telebirr.deviceId) {
    fileCfg.providers.telebirr.deviceId = fileCfg.deviceId
  }

  // Environment overrides
  const envDefaultProvider = process.env.BERGD_DEFAULT_PROVIDER || process.env.DEFAULT_PROVIDER
  if (envDefaultProvider) {
    fileCfg.defaultProvider = envDefaultProvider.toLowerCase()
  } else if (!fileCfg.defaultProvider) {
    fileCfg.defaultProvider = "telebirr"
  }

  // Telebirr env overrides
  const envTelebirrToken = process.env.BERGD_TELEBIRR_TOKEN || process.env.TELEBIRR_TOKEN
  if (envTelebirrToken) fileCfg.providers.telebirr.token = envTelebirrToken
  const envTelebirrPhone = process.env.BERGD_TELEBIRR_PHONE || process.env.TELEBIRR_PHONE
  if (envTelebirrPhone) fileCfg.providers.telebirr.phone = envTelebirrPhone
  const envTelebirrDevice = process.env.BERGD_TELEBIRR_DEVICE_ID || process.env.TELEBIRR_DEVICE_ID
  if (envTelebirrDevice) fileCfg.providers.telebirr.deviceId = envTelebirrDevice

  // CBE env overrides
  if (process.env.CBE_ACCESS_TOKEN) fileCfg.providers.cbe.accessToken = process.env.CBE_ACCESS_TOKEN
  if (process.env.CBE_PHONE) fileCfg.providers.cbe.phone = process.env.CBE_PHONE
  if (process.env.CBE_ACCOUNT_NUMBER) fileCfg.providers.cbe.accountNumber = process.env.CBE_ACCOUNT_NUMBER
  if (process.env.CBE_API_BASE) fileCfg.providers.cbe.apiBase = process.env.CBE_API_BASE
  if (process.env.CBE_APP_ID) fileCfg.providers.cbe.appId = process.env.CBE_APP_ID
  if (process.env.CBE_APP_VERSION) fileCfg.providers.cbe.appVersion = process.env.CBE_APP_VERSION
  if (process.env.CBE_DEVICE_ID) fileCfg.providers.cbe.deviceId = process.env.CBE_DEVICE_ID
  if (process.env.CBE_DEVICE_MODEL) fileCfg.providers.cbe.deviceModel = process.env.CBE_DEVICE_MODEL
  if (process.env.CBE_TWO_FACTOR_TOKEN) fileCfg.providers.cbe.twoFactorToken = process.env.CBE_TWO_FACTOR_TOKEN
  if (process.env.CBE_REFRESH_TOKEN) fileCfg.providers.cbe.refreshToken = process.env.CBE_REFRESH_TOKEN

  return fileCfg
}

export function saveConfig(updates = {}, provider = null) {
  const current = loadConfig()
  let next = { ...current }

  if (provider) {
    const p = provider.toLowerCase()
    next.providers = next.providers || {}
    next.providers[p] = { ...(next.providers[p] || {}), ...updates }

    // Maintain backward compatibility for telebirr root keys
    if (p === "telebirr") {
      if (updates.token !== undefined) next.token = updates.token
      if (updates.phone !== undefined) next.phone = updates.phone
      if (updates.deviceId !== undefined) next.deviceId = updates.deviceId
      if (updates.pinEnc !== undefined) next.pinEnc = updates.pinEnc
    }
  } else {
    next = { ...next, ...updates }
  }

  const targetPath = configFilePath()
  try {
    const dir = path.dirname(targetPath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
    fs.renameSync(tmp, targetPath)
    _rawFileCache = null
    return next
  } catch (err) {
    log.error(`Failed to write config to ${targetPath}:`, err.message)
    throw err
  }
}
