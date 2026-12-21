/**
 * Bergd API: Core Secret Vault
 *
 * AES-256-GCM envelope encryption for storing sensitive credentials
 * (like wallet PINs and session tokens) at rest on the server.
 */

import crypto from "node:crypto"
import { loadConfig, saveConfig } from "./config.js"
import { sha256, constantTimeEqual } from "./utils.js"

/**
 * Resolve wallet encryption secret from environment.
 * Priority: BERGD_WALLET_SECRET > TELEBIRR_WALLET_SECRET > WALLET_SECRET
 */
export const walletSecret = () =>
  process.env.BERGD_WALLET_SECRET ||
  process.env.TELEBIRR_WALLET_SECRET ||
  process.env.WALLET_SECRET ||
  ""

/**
 * Derive 32-byte AES-256 key from wallet secret via SHA-256.
 * Returns null if no secret is configured.
 */
export function walletSecretKey() {
  const s = walletSecret()
  return s ? crypto.createHash("sha256").update(s, "utf-8").digest() : null
}

/**
 * v1.{iv}.{ciphertext}.{authTag}, all base64url: throws when no secret is configured.
 */
export function encryptSecret(plaintext, keyOverride = null) {
  const key = keyOverride || walletSecretKey()
  if (!key) {
    throw new Error(
      "BERGD_WALLET_SECRET (or TELEBIRR_WALLET_SECRET) is not set: the server cannot encrypt and hold the PIN. Set a long random secret first.",
    )
  }
  const iv = crypto.randomBytes(12)
  const enc = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([enc.update(String(plaintext), "utf-8"), enc.final()])
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}.${enc.getAuthTag().toString("base64url")}`
}

/**
 * Inverse of encryptSecret; throws on missing secret, tamper, or format mismatch.
 */
export function decryptSecret(blob, keyOverride = null) {
  const key = keyOverride || walletSecretKey()
  if (!key) {
    const e = new Error("BERGD_WALLET_SECRET (or TELEBIRR_WALLET_SECRET) is not set: cannot decrypt the server-held PIN")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  const [v, iv, ct, tag] = String(blob).split(".")
  if (v !== "v1" || !iv || !ct || !tag) {
    const e = new Error("Stored wallet PIN has an unrecognized format: log in again to re-store it")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  try {
    const dec = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"))
    dec.setAuthTag(Buffer.from(tag, "base64url"))
    return Buffer.concat([dec.update(Buffer.from(ct, "base64url")), dec.final()]).toString("utf-8")
  } catch {
    const e = new Error(
      "Stored wallet PIN failed to decrypt (wrong or rotated BERGD_WALLET_SECRET): log in again to re-store it",
    )
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
}

const TOKEN_KEY_INFO = Buffer.from("bergd-pin-v2", "utf-8")
const DUAL_KEY_INFO = Buffer.from("bergd-pin-v3", "utf-8")

function deriveTokenKey(rawToken, salt) {
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(rawToken, "utf-8"), salt, TOKEN_KEY_INFO, 32),
  )
}

function deriveDualKey(rawToken, secret, salt) {
  const tokenDigest = crypto.createHash("sha256").update(rawToken, "utf-8").digest()
  const secretDigest = crypto.createHash("sha256").update(secret, "utf-8").digest()
  const ikm = Buffer.concat([tokenDigest, secretDigest])
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, DUAL_KEY_INFO, 32))
}

/**
 * Encrypt a secret bound to BOTH a caller token and BERGD_WALLET_SECRET:
 * `v3.{salt}.{iv}.{ciphertext}.{authTag}` (all base64url).
 * Requires config.json + caller token + BERGD_WALLET_SECRET to decrypt.
 */
export function encryptSecretDualKey(plaintext, rawToken, secretOverride = null) {
  const secret = secretOverride || walletSecret()
  if (!rawToken || typeof rawToken !== "string") {
    throw new Error("A caller token is required for v3 dual-key secret encryption")
  }
  if (!secret) {
    throw new Error("BERGD_WALLET_SECRET is required for v3 dual-key secret encryption")
  }
  const salt = crypto.randomBytes(16)
  const key = deriveDualKey(rawToken, secret, salt)
  const iv = crypto.randomBytes(12)
  const enc = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([enc.update(String(plaintext), "utf-8"), enc.final()])
  return `v3.${salt.toString("base64url")}.${iv.toString("base64url")}.${ct.toString("base64url")}.${enc.getAuthTag().toString("base64url")}`
}

/**
 * Inverse of encryptSecretDualKey; throws WALLET_PIN_UNAVAILABLE on missing/wrong token,
 * missing/wrong BERGD_WALLET_SECRET, tamper, or unrecognized format.
 */
export function decryptSecretDualKey(blob, rawToken, secretOverride = null) {
  const secret = secretOverride || walletSecret()
  if (!rawToken || typeof rawToken !== "string" || !secret) {
    const e = new Error("Both caller token and BERGD_WALLET_SECRET are required to decrypt the stored wallet PIN")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  const [v, salt, iv, ct, tag] = String(blob).split(".")
  if (v !== "v3" || !salt || !iv || !ct || !tag) {
    const e = new Error("Stored wallet PIN has an unrecognized v3 format: log in again to re-store it")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  try {
    const key = deriveDualKey(rawToken, secret, Buffer.from(salt, "base64url"))
    const dec = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"))
    dec.setAuthTag(Buffer.from(tag, "base64url"))
    return Buffer.concat([dec.update(Buffer.from(ct, "base64url")), dec.final()]).toString("utf-8")
  } catch {
    const e = new Error("Stored wallet PIN failed to decrypt (wrong caller token or rotated BERGD_WALLET_SECRET)")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
}

/**
 * Encrypt a secret bound to a caller's plaintext `bgd_...` token:
 * `v2.{salt}.{iv}.{ciphertext}.{authTag}` (all base64url).
 * Because config.json only stores SHA-256(token), the ciphertext cannot be
 * decrypted from disk alone without presenting the caller token on a request.
 */
export function encryptSecretForToken(plaintext, rawToken) {
  if (!rawToken || typeof rawToken !== "string") {
    throw new Error("A caller token is required for token-bound secret encryption")
  }
  const salt = crypto.randomBytes(16)
  const key = deriveTokenKey(rawToken, salt)
  const iv = crypto.randomBytes(12)
  const enc = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([enc.update(String(plaintext), "utf-8"), enc.final()])
  return `v2.${salt.toString("base64url")}.${iv.toString("base64url")}.${ct.toString("base64url")}.${enc.getAuthTag().toString("base64url")}`
}

/**
 * Inverse of encryptSecretForToken; throws WALLET_PIN_UNAVAILABLE on wrong token, tamper, or bad format.
 */
export function decryptSecretForToken(blob, rawToken) {
  if (!rawToken || typeof rawToken !== "string") {
    const e = new Error("Caller token required to decrypt the stored wallet PIN")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  const [v, salt, iv, ct, tag] = String(blob).split(".")
  if (v !== "v2" || !salt || !iv || !ct || !tag) {
    const e = new Error("Stored wallet PIN has an unrecognized v2 format: log in again to re-store it")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
  try {
    const key = deriveTokenKey(rawToken, Buffer.from(salt, "base64url"))
    const dec = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"))
    dec.setAuthTag(Buffer.from(tag, "base64url"))
    return Buffer.concat([dec.update(Buffer.from(ct, "base64url")), dec.final()]).toString("utf-8")
  } catch {
    const e = new Error("Stored wallet PIN failed to decrypt with the provided caller token")
    e.code = "WALLET_PIN_UNAVAILABLE"
    e.status = 400
    throw e
  }
}

/**
 * Encrypt a wallet PIN with the strongest available envelope:
 *   - v3 (dual-key): caller token + BERGD_WALLET_SECRET (preferred)
 *   - v2 (token-bound): caller token only (when BERGD_WALLET_SECRET is unset)
 *   - v1 (server-key): BERGD_WALLET_SECRET only (standalone fallback)
 * Returns null if neither key source is available.
 */
export function encryptPinForStorage(pin, rawToken = null) {
  if (rawToken && walletSecret()) return encryptSecretDualKey(pin, rawToken)
  if (rawToken) return encryptSecretForToken(pin, rawToken)
  if (walletSecretKey()) return encryptSecret(pin)
  return null
}

/**
 * Decrypt a v3 (dual-key), v2 (token-bound), or v1 (BERGD_WALLET_SECRET) secret blob.
 */
export function decryptStoredPin(blob, rawToken = null) {
  const s = String(blob)
  if (s.startsWith("v3.")) return decryptSecretDualKey(s, rawToken)
  if (s.startsWith("v2.")) return decryptSecretForToken(s, rawToken)
  return decryptSecret(s)
}

export const VALID_SCOPES = ["read", "send", "receive", "bank", "raw"]
export const DEFAULT_SIGNUP_SCOPES = ["read", "send", "receive", "bank"]

/**
 * Validate optional caller token metadata (`name`, `scopes`) during HTTP signup.
 */
export function parseSignupTokenOptions(body = {}) {
  let name = null
  if (body?.name !== undefined && body?.name !== null && body?.name !== "") {
    const trimmed = String(body.name).trim()
    if (trimmed.length < 2 || trimmed.length > 40) {
      return { error: { code: "INVALID_FIELD_NAME", message: "body.name must be 2–40 characters" } }
    }
    name = trimmed
  }

  let scopes = null
  if (body?.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
      return {
        error: {
          code: "INVALID_SCOPES",
          message: `body.scopes must be a non-empty array of: ${VALID_SCOPES.join(", ")}`,
        },
      }
    }
    for (const s of body.scopes) {
      if (!VALID_SCOPES.includes(s)) {
        return {
          error: {
            code: "INVALID_SCOPES",
            message: `Unknown scope '${s}'. Valid: ${VALID_SCOPES.join(", ")}`,
          },
        }
      }
    }
    scopes = [...new Set(body.scopes)]
  }

  return { name, scopes }
}

/**
 * Generate a cryptographically secure `bgd_...` caller token and its record.
 * In the 1-Token = 1-Account model, each token is bound to exactly one bank account (or unbound until first OTP login).
 */
export function issueCallerToken({
  name = "default",
  scopes = ["read", "send", "receive", "bank"],
  expiresInDays = null,
  rateLimitPerMinute = null,
  provider = null,
  phone = null,
} = {}) {
  const secret = `bgd_${crypto.randomBytes(24).toString("base64url")}`
  const hash = sha256(secret)
  const expiresAt = expiresInDays ? Date.now() + expiresInDays * 86_400_000 : null
  const record = {
    id: `ct_${crypto.randomBytes(4).toString("hex")}`,
    name,
    prefix: secret.slice(0, 12),
    hash,
    scopes: [...new Set(scopes)],
    createdAt: Date.now(),
    expiresAt,
    lastUsedAt: null,
    revokedAt: null,
    provider: provider ? provider.toLowerCase() : null,
    phone: phone || null,
    account: null,
    accounts: {}, // backwards compatibility shim
    ...(rateLimitPerMinute ? { rateLimitPerMinute } : {}),
  }
  return { token: secret, record }
}

/**
 * Bind verified bank account credentials directly to a specific caller token.
 * In the 1-Token = 1-Account model:
 * - If tokenCandidate matches an active record, binds record.provider and record.account directly.
 * - If no token is provided, issues a new bgd_... token and ties this single account to it.
 */
export function bindAccountToCallerToken({
  tokenCandidate = null,
  provider,
  accountData = {},
  defaultName = null,
  scopes = null,
} = {}) {
  const p = (provider || "telebirr").toLowerCase()
  const cfg = loadConfig()
  const existingTokens = cfg.callerTokens || []
  let matched = null
  let plainToken = tokenCandidate

  if (tokenCandidate) {
    const hash = sha256(tokenCandidate)
    matched = existingTokens.find((t) => constantTimeEqual(t.hash, hash))
  }

  const normalizedAccount = {
    ...accountData,
    provider: p,
    linkedAt: Date.now(),
  }

  if (matched) {
    if (scopes && Array.isArray(scopes) && scopes.length > 0) {
      matched.scopes = [...new Set(scopes)]
    }
    const isSameProvider = matched.provider === p
    matched.provider = p
    matched.phone = accountData.phone || (isSameProvider ? matched.phone : null) || null
    matched.account = {
      ...(isSameProvider ? (matched.account || {}) : {}),
      ...normalizedAccount,
    }
    // Backwards-compatible shim
    matched.accounts = { [p]: matched.account }

    saveConfig({ callerTokens: existingTokens })
    return { token: plainToken, record: matched, isNew: false }
  } else {
    const { token, record } = issueCallerToken({
      name: defaultName || `${p}-${accountData.phone || "account"}`,
      scopes: (scopes && Array.isArray(scopes) && scopes.length > 0) ? scopes : ["read", "send", "receive", "bank"],
      provider: p,
      phone: accountData.phone || null,
    })
    record.provider = p
    record.account = normalizedAccount
    record.accounts = { [p]: normalizedAccount }

    saveConfig({ callerTokens: [...existingTokens, record] })
    return { token, record, isNew: true }
  }
}

/**
 * Look up a caller token record by plaintext token using constant-time hash comparison.
 */
export function findCallerTokenRecord(rawToken, records = null) {
  if (!rawToken || typeof rawToken !== "string") return null
  const hash = sha256(rawToken)
  const list = records ?? (loadConfig().callerTokens || [])
  return list.find((t) => constantTimeEqual(t.hash, hash)) || null
}

