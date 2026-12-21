/**
 * Bergd API: Telebirr Wire Cryptography
 *
 * Wire encryption and request signing matching Telebirr's AppCube super-app gateway:
 *   - RSA-OAEP (SHA-1) for dynamic HMAC key exchange
 *   - RSA-PKCS#1 v1.5 for PIN and payload encryption
 *   - HMAC-SHA256 request payload signatures
 */

import crypto from "node:crypto"

// Keys

export const SIGN_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAmHeA4cFyHpVp1s4os4h2
JeU2Te2zpbaBpzhV8x9J43r8hqferIi21fdudc70XkolpEOQERzSegh6QR9MA3Tl
PjRTdaW2WSKwx+D9IX9N6Uty6EL6tS39v0b76+EV7qJAedXvtb78KlPTonguq1kp
Uq08K8gF12ifUA/u/Iejcj6fK82vGBmgtlY2EbeaeAIkwLBBWDmHIkexgzf003+a
1M0/+XHVUaaOxWkcmpOrdTPA9TeVPRX4TIYQLMBMPd0y+9DJPoTGpbJYJf/J0xvU
SwP285QDpxR+1ZLg7FREqgkOTC/DgJ1cL/aX8LnxpCU3DG+608RNp6MJa2AF+y+x
5nTs5zKKVLPd1U4Vjh2dXa/ETN32HtfFjY670fLDjlwM7chIRLX2RL6RD3YSeEH2
TBT/TMlCxLcaG+E0O1rzcSKyBPCjj5clwVQ3mQ2u7dtCm4zz2nAyyLIpR+WId0nS
7egTsHokeV7fpU6kvdNVfamACDxQzFb9nLrJmj6y2YUnXhbyquhWt8XjzDEZneKD
DyS6jQddkz8Az0u8khckM1V3YzEYlXpvesCc5r63QXqri5McWEzfL9TCWkufa3WB
KVVSp4B2sxP5Z6GvAyrzNycjycIFkgqa/AeLN76xEssyPHMUtgx6cPnwmy1aa0X+
xbFl/ovpywgR3h5GVqy0oR8CAwEAAQ==
-----END PUBLIC KEY-----`

export const PIN_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqLcFdVcV7HdEOotsNLoM
PhD74CX1ejzcgfNuiJNy9pTySxbszRBCWxmok3Unul4rX/zyVD/6vDb9nbqRywZI
gR46UOn+tR3vGXXPX6igxgS6DYTaQV8W858yOGLuoYwRi5xeQJfczAMU4o+sCxlB
bMCqYs4nzW81fi8iF2OEUdrfJcbamhSnksdgfD/nomWy9MESAz1QufrOBnaRX2N0
CKsi8SNmzsghpfP15VLiIVV8YXPFKtd9sY37FpY28OKGjKG5wdije/bzFL8qEcPD
hqYGuVaGkhX1bkI0iH+UcFtYYrZv/Fyb5jRHXmNLiq4mMG0fMH8ENxNACFtRZTDI
IQIDAQAB
-----END PUBLIC KEY-----`

// Pre-parsed KeyObjects avoid re-parsing PEM on every encryption call
const SIGN_KEY_OBJECT = crypto.createPublicKey(SIGN_KEY)
const PIN_KEY_OBJECT = crypto.createPublicKey(PIN_KEY)
const PIN_RANDOM_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz"

// Encryption

/** RSA-OAEP (SHA-1) with the transport sign key: used for Authorization HMAC key exchange. */
export function encryptOAEP(plaintext) {
  const buf = crypto.publicEncrypt(
    { key: SIGN_KEY_OBJECT, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
    Buffer.from(plaintext, "utf-8"),
  )
  return buf.toString("base64")
}

/** RSA PKCS#1 v1.5 with the PIN key: used for plain field encryption. */
export function encryptPKCS1(plaintext) {
  const buf = crypto.publicEncrypt(
    { key: PIN_KEY_OBJECT, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(plaintext, "utf-8"),
  )
  return buf.toString("base64")
}

/**
 * Telebirr PIN format: pin + timestamp + "03" + 4 random chars, RSA-PKCS1 encrypted.
 * Must be called with the same timestamp used inside the request payload.
 */
export function encryptPinET(pin, timestamp) {
  const ts = timestamp || String(Date.now())
  let random4 = ""
  for (let i = 0; i < 4; i++) {
    random4 += PIN_RANDOM_CHARS[crypto.randomInt(0, PIN_RANDOM_CHARS.length)]
  }
  return encryptPKCS1(String(pin).trim() + ts + "03" + random4)
}

export function encryptField(plaintext) {
  return encryptPKCS1(String(plaintext).trim())
}

// Signing

export function hmacSHA256(key, data) {
  return crypto.createHmac("sha256", key).update(data, "utf-8").digest("hex").toLowerCase()
}
