/**
 * Bergd API: Core Utilities
 *
 * Provider-agnostic utility functions for normalization, masking, formatting, and hashing.
 */

import crypto from "node:crypto"
import fs from "node:fs"

function readPackageVersion() {
  try {
    const raw = fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw)
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {}
  return "0.1.0-beta.1"
}

export const APP_VERSION = readPackageVersion()

/**
 * Normalize any Ethiopian phone format to international "2519xxxxxxxx" or "2517xxxxxxxx".
 * Accepts +2519…, 2519…, 09…, 07..., 9…, 7..., and double-prefixed input.
 */
export function normalizePhone(raw) {
  if (!raw) return ""
  let clean = String(raw).replace(/\D/g, "")
  while (clean.startsWith("251251")) {
    clean = clean.substring(3)
  }
  if (clean.startsWith("2510") && clean.length > 5) {
    clean = "251" + clean.substring(4)
  }
  if (clean.startsWith("0") && clean.length === 10) {
    clean = "251" + clean.substring(1)
  }
  if ((clean.startsWith("9") || clean.startsWith("7")) && clean.length === 9) {
    clean = "251" + clean
  }
  return clean
}

/**
 * Format a numeric amount to two decimal places (e.g. "50.00").
 * Throws a tagged error for invalid amounts.
 */
export function formatAmount(amount, { allowZero = false } = {}) {
  const n = typeof amount === "string" ? Number(amount.trim()) : Number(amount)
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    const e = new Error(`amount must be a ${allowZero ? "non-negative" : "positive"} number, got: ${JSON.stringify(amount)}`)
    e.status = 400
    e.code = "INVALID_AMOUNT"
    throw e
  }
  return n.toFixed(2)
}

/**
 * Format a transaction fee to two decimal places, safely accepting 0.00.
 */
export function formatFee(fee) {
  if (fee == null || fee === "") return "0.00"
  const n = typeof fee === "string" ? Number(fee.trim()) : Number(fee)
  if (!Number.isFinite(n) || n < 0) return "0.00"
  return n.toFixed(2)
}

/**
 * Mask a phone number for safe logging and status reporting (e.g. "2519***3344").
 */
export function maskPhone(phone) {
  if (!phone) return null
  const s = String(phone).trim()
  if (s.length <= 6) return s
  return s.slice(0, 4) + "***" + s.slice(-4)
}

/**
 * Mask a sensitive token or secret (e.g. "abc1***def2").
 */
export function maskToken(token) {
  if (!token) return null
  const s = String(token).trim()
  if (s.length <= 8) return "***"
  return s.slice(0, 4) + "***" + s.slice(-4)
}

/**
 * Timing-resistant equality check for strings of any length.
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

/**
 * Extract a caller token candidate from Authorization Bearer, X-Caller-Token,
 * or optionally body.token (used only by Telebirr auth endpoints).
 */
export function extractCallerToken(req, { rawToken = null, body = null, allowBody = false } = {}) {
  if (rawToken) return rawToken
  const headers = req?.headers
  if (headers) {
    const authHeader = headers.authorization || ""
    if (authHeader.startsWith("Bearer ") || authHeader.startsWith("bearer ")) {
      const tok = authHeader.slice(7).trim()
      if (tok) return tok
    }
    if (headers["x-caller-token"]) {
      const tok = String(headers["x-caller-token"]).trim()
      if (tok) return tok
    }
  }
  if (allowBody && body?.token) {
    const tok = String(body.token).trim()
    if (tok) return tok
  }
  return null
}

/**
 * Compute SHA-256 hex digest of string data.
 */
export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex")
}

export const uuid4 = () => crypto.randomUUID()
export const randomHex64 = () => crypto.randomBytes(32).toString("hex")
