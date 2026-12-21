/**
 * Bergd API: Telebirr Protocol Helpers
 *
 * Success/error code validation and protocol formatting for Telebirr AppCube gateway.
 */

import crypto from "node:crypto"

/** Success codes emitted by the Telebirr gateway. */
export function isSuccessCode(code) {
  if (code == null) return false
  const s = String(code)
  return s === "0" || s === "00000000" || s.startsWith("SYS000") || s.toLowerCase().includes("success")
}

/** Codes meaning the session token is dead / expired / revoked. */
export const SESSION_EXPIRED_CODES = ["60720004", "60700011", "app.token_mismatch"]
export const SESSION_EXPIRED_CODE_SET = new Set(SESSION_EXPIRED_CODES)

/**
 * Standard Telebirr device info structure.
 */
export function defaultDeviceInfo(deviceId = null) {
  return {
    deviceId: deviceId || crypto.randomBytes(8).toString("hex"),
    deviceModel: "BergdGateway/2.0",
    osType: "android",
    osVersion: "14",
    clientVersion: "3.2.0",
  }
}

/**
 * Supported Ethiopian commercial banks accessible via Telebirr EthSwitch interbank transfer.
 */
export const SUPPORTED_TELEBIRR_BANKS = [
  { id: "cbe", name: "Commercial Bank of Ethiopia", code: "CBE", shortCode: "0003" },
  { id: "awash", name: "Awash International Bank", code: "AWASH", shortCode: "0005" },
  { id: "dashen", name: "Dashen Bank", code: "DASHEN", shortCode: "0006" },
  { id: "abyssinia", name: "Bank of Abyssinia", code: "BOA", shortCode: "0007" },
  { id: "wegagen", name: "Wegagen Bank", code: "WEGAGEN", shortCode: "0008" },
  { id: "hibret", name: "Hibret Bank", code: "HIBRET", shortCode: "0009" },
  { id: "nib", name: "Nib International Bank", code: "NIB", shortCode: "0010" },
  { id: "coop", name: "Cooperative Bank of Oromia", code: "COOP", shortCode: "0011" },
  { id: "lion", name: "Lion International Bank", code: "LIB", shortCode: "0012" },
  { id: "oromia", name: "Oromia Bank", code: "OROMIA", shortCode: "0013" },
  { id: "berhan", name: "Berhan Bank", code: "BERHAN", shortCode: "0014" },
  { id: "amhara", name: "Amhara Bank", code: "AMHARA", shortCode: "0015" },
  { id: "enat", name: "Enat Bank", code: "ENAT", shortCode: "0016" },
  { id: "global", name: "Global Bank Ethiopia", code: "GLOBAL", shortCode: "0017" },
  { id: "sinqee", name: "Sinqee Bank", code: "SINQEE", shortCode: "0018" },
  { id: "tsedey", name: "Tsedey Bank", code: "TSEDEY", shortCode: "0019" },
  { id: "zamzam", name: "ZamZam Bank (Interest Free)", code: "ZAMZAM", shortCode: "0020" },
  { id: "hijra", name: "Hijra Bank (Interest Free)", code: "HIJRA", shortCode: "0021" },
]
