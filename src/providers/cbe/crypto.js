/**
 * Bergd API: CBE Security & Cryptography
 *
 * Device fingerprint generation, handshake payload structures,
 * and signature helpers for CBE Mobile Banking (com.combanketh.mobilebanking).
 *
 * The live gateway validates X-App-ID / X-App-Version as UUIDs and resolves
 * the pair against its app registry. The defaults below are the real pair
 * shipped in CBE's public mbreciept.cbe.com.et bundle (the same identity the
 * cbe-tui uses). Unknown pairs answer 403 APP_IS_SUSPENDED.
 */

import crypto from "node:crypto"

export const DEFAULT_CBE_APP_ID = "d1292e42-7400-49de-a2d3-9731caa4c819"
export const DEFAULT_CBE_APP_VERSION = "0a01980b-9859-1369-8198-59f403820000"

/**
 * The gateway calls the credential returned by /two-factor/validate a
 * "two-factor access token". Captures and specs disagree on the exact
 * spelling, and unknown headers are ignored, so send the plausible aliases
 * together — exactly like cbe-tui.
 */
export const CBE_TWO_FACTOR_HEADERS = [
  "X-2FA-Token",
  "X-2FA-Access-Token",
  "X-TFA-Token",
  "X-TFA-Access-Token",
  "X-Two-Factor-Token",
  "X-Two-Factor-Access-Token",
]

/**
 * Generate a consistent device fingerprint ID if one isn't provided.
 * The live app presents one stable identity per install, so callers should
 * persist this value and reuse it across boots.
 */
export function generateCbeDeviceId(seed = null) {
  if (seed) {
    return "cbe_dev_" + crypto.createHash("sha256").update(seed + "_device").digest("hex").slice(0, 16)
  }
  return "cbe_dev_" + crypto.randomBytes(8).toString("hex")
}

/**
 * Build standard headers for CBE mobile banking requests.
 */
export function buildCbeHeaders({
  appId = DEFAULT_CBE_APP_ID,
  appPlatform = "android",
  appVersion = DEFAULT_CBE_APP_VERSION,
  deviceModel = "Samsung SM-A075F",
  deviceId = null,
  token = null,
  twoFactorToken = null,
  handshakeId = null,
} = {}) {
  const h = {
    "X-App-ID": appId,
    "X-App-Version": String(appVersion),
    "X-App-Platform": appPlatform,
    "X-App-Device": deviceModel,
    "X-App-Device-Id": deviceId || generateCbeDeviceId(),
    "Content-Type": "application/json",
    Accept: "application/json",
  }
  if (token) {
    h["Authorization"] = `Bearer ${token}`
  }
  if (twoFactorToken) {
    for (const name of CBE_TWO_FACTOR_HEADERS) h[name] = twoFactorToken
  }
  if (handshakeId) {
    h["X-Handshake-ID"] = handshakeId
  }
  return h
}
