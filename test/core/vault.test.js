import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { encryptSecret, decryptSecret, encryptSecretForToken, decryptSecretForToken, encryptSecretDualKey, decryptSecretDualKey, encryptPinForStorage, decryptStoredPin, walletSecretKey, issueCallerToken, bindAccountToCallerToken, findCallerTokenRecord } from "../../src/core/vault.js"
import { saveConfig, clearConfigCache } from "../../src/core/config.js"
import { normalizePhone, formatAmount, maskPhone, maskToken, constantTimeEqual, extractCallerToken } from "../../src/core/utils.js"

let tmpConfigPath
let origWalletSecret

test.before(() => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-vault-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfigPath, JSON.stringify({ providers: { telebirr: {}, cbe: {} }, callerTokens: [] }))
  process.env.BERGD_CONFIG_PATH = tmpConfigPath
  clearConfigCache()

  origWalletSecret = process.env.BERGD_WALLET_SECRET
})

test.after(() => {
  if (origWalletSecret !== undefined) {
    process.env.BERGD_WALLET_SECRET = origWalletSecret
  } else {
    delete process.env.BERGD_WALLET_SECRET
  }

  try {
    if (tmpConfigPath && fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath)
  } catch {}
  delete process.env.BERGD_CONFIG_PATH
  clearConfigCache()
})

test("vault: encrypts and decrypts secrets with AES-256-GCM", () => {
  process.env.BERGD_WALLET_SECRET = "test-secret-salt-32-chars-long-12345"
  const pin = "1234"
  const blob = encryptSecret(pin)
  assert.ok(blob.startsWith("v1."), "Blob should start with v1.")

  const decrypted = decryptSecret(blob)
  assert.equal(decrypted, pin)
})

test("vault: throws tagged error on tampering or bad format", () => {
  process.env.BERGD_WALLET_SECRET = "test-secret-salt-32-chars-long-12345"
  assert.throws(() => decryptSecret("invalid-blob"), { code: "WALLET_PIN_UNAVAILABLE" })
})

test("vault: throws error when wallet secret is missing", () => {
  delete process.env.BERGD_WALLET_SECRET
  delete process.env.TELEBIRR_WALLET_SECRET
  delete process.env.WALLET_SECRET
  assert.throws(() => encryptSecret("1234"), /BERGD_WALLET_SECRET/)
  assert.throws(() => decryptSecret("v1.iv.ct.tag"), { code: "WALLET_PIN_UNAVAILABLE" })
})

test("vault: 1-token-to-1-bank-account issuance and OTP binding", () => {
  // 1. Issue new token and register in config
  const { token, record } = issueCallerToken({ name: "pos-cbe", scopes: ["read", "send"] })
  assert.ok(token.startsWith("bgd_"))
  assert.equal(record.name, "pos-cbe")
  assert.equal(record.account, null)
  saveConfig({ callerTokens: [record] })

  // 2. Bind CBE account to token
  const binding = bindAccountToCallerToken({
    tokenCandidate: token,
    provider: "cbe",
    accountData: {
      accountNumber: "1000987654321",
      accessToken: "cbe_token_val_123",
      phone: "251911223344",
    },
  })
  assert.equal(binding.isNew, false)
  assert.equal(binding.record.provider, "cbe")
  assert.equal(binding.record.account.accountNumber, "1000987654321")
  assert.equal(binding.record.account.accessToken, "cbe_token_val_123")
  assert.equal(binding.record.account.provider, "cbe")

  // 3. Auto-issue new token if no candidate provided
  const autoBinding = bindAccountToCallerToken({
    tokenCandidate: null,
    provider: "telebirr",
    accountData: {
      phone: "251912345678",
      token: "tb_auto_token_999",
    },
  })
  assert.equal(autoBinding.isNew, true)
  assert.ok(autoBinding.token.startsWith("bgd_"))
  assert.equal(autoBinding.record.provider, "telebirr")
  assert.equal(autoBinding.record.account.phone, "251912345678")

  // 4. Issue new token with custom scopes
  const customScopeBinding = bindAccountToCallerToken({
    tokenCandidate: null,
    provider: "telebirr",
    accountData: {
      phone: "251922334455",
      token: "tb_custom_scope_token",
    },
    scopes: ["read", "receive"],
  })
  assert.equal(customScopeBinding.isNew, true)
  assert.deepEqual(customScopeBinding.record.scopes, ["read", "receive"])
})

test("utils: phone normalization handles varied Ethiopian formats", () => {
  assert.equal(normalizePhone("0911223344"), "251911223344")
  assert.equal(normalizePhone("0711223344"), "251711223344")
  assert.equal(normalizePhone("+251911223344"), "251911223344")
  assert.equal(normalizePhone("251251911223344"), "251911223344")
  assert.equal(normalizePhone("2510911223344"), "251911223344")
  assert.equal(normalizePhone("911223344"), "251911223344")
})

test("utils: amount formatting validates positive decimals", () => {
  assert.equal(formatAmount("50"), "50.00")
  assert.equal(formatAmount(50.5), "50.50")
  assert.equal(formatAmount("100.256"), "100.26")
  assert.throws(() => formatAmount("-10"), { code: "INVALID_AMOUNT" })
  assert.throws(() => formatAmount("abc"), { code: "INVALID_AMOUNT" })
})

test("utils: masking protects sensitive data in logs", () => {
  assert.equal(maskPhone("251911223344"), "2519***3344")
  assert.equal(maskToken("cbe_secret_token_123456"), "cbe_***3456")
})

test("utils & vault: constantTimeEqual, extractCallerToken, and findCallerTokenRecord", () => {
  assert.equal(constantTimeEqual("abc", "abc"), true)
  assert.equal(constantTimeEqual("abc", "abd"), false)
  assert.equal(constantTimeEqual("abc", "abcd"), false)
  assert.equal(constantTimeEqual(null, "abc"), false)

  assert.equal(extractCallerToken({ headers: { authorization: "Bearer bgd_hdr" } }), "bgd_hdr")
  assert.equal(extractCallerToken({ headers: { "x-caller-token": "bgd_x" } }), "bgd_x")
  assert.equal(extractCallerToken({ headers: {} }, { body: { token: "bgd_body" }, allowBody: false }), null)
  assert.equal(extractCallerToken({ headers: {} }, { body: { token: "bgd_body" }, allowBody: true }), "bgd_body")

  const { token, record } = issueCallerToken({ name: "lookup-test", scopes: ["read"] })
  assert.equal(findCallerTokenRecord(token, [record])?.id, record.id)
  assert.equal(findCallerTokenRecord("bgd_wrong", [record]), null)
})

test("vault: token-bound v2 PIN encryption decrypts only with matching caller token", () => {
  const { token: tokA } = issueCallerToken({ name: "tok-a", scopes: ["read", "send"] })
  const { token: tokB } = issueCallerToken({ name: "tok-b", scopes: ["read", "send"] })

  const blob = encryptSecretForToken("4321", tokA)
  assert.ok(blob.startsWith("v2."))
  assert.equal(decryptSecretForToken(blob, tokA), "4321")
  assert.equal(decryptStoredPin(blob, tokA), "4321")

  // Wrong token or missing token must fail
  assert.throws(() => decryptSecretForToken(blob, tokB), { code: "WALLET_PIN_UNAVAILABLE" })
  assert.throws(() => decryptSecretForToken(blob, null), { code: "WALLET_PIN_UNAVAILABLE" })
  assert.throws(() => decryptStoredPin(blob, tokB), { code: "WALLET_PIN_UNAVAILABLE" })

  // Tampered ciphertext must fail deterministically (flip first character)
  const parts = blob.split(".")
  parts[3] = (parts[3].startsWith("A") ? "B" : "A") + parts[3].slice(1)
  assert.throws(() => decryptSecretForToken(parts.join("."), tokA), { code: "WALLET_PIN_UNAVAILABLE" })

  // encryptPinForStorage prefers v2 when rawToken is present without BERGD_WALLET_SECRET
  delete process.env.BERGD_WALLET_SECRET
  const autoV2 = encryptPinForStorage("9876", tokA)
  assert.ok(autoV2.startsWith("v2."))
  assert.equal(decryptStoredPin(autoV2, tokA), "9876")
  assert.equal(encryptPinForStorage("9876", null), null)
})

test("vault: dual-key v3 PIN encryption requires both caller token and BERGD_WALLET_SECRET", () => {
  const { token: tokA } = issueCallerToken({ name: "tok-dual-a", scopes: ["read", "send"] })
  const { token: tokB } = issueCallerToken({ name: "tok-dual-b", scopes: ["read", "send"] })

  process.env.BERGD_WALLET_SECRET = "server-secret-value-for-v3"
  try {
    const blob = encryptPinForStorage("2580", tokA)
    assert.ok(blob.startsWith("v3."))
    assert.equal(decryptStoredPin(blob, tokA), "2580")
    assert.equal(decryptSecretDualKey(blob, tokA), "2580")

    // Wrong token fails even with correct BERGD_WALLET_SECRET
    assert.throws(() => decryptStoredPin(blob, tokB), { code: "WALLET_PIN_UNAVAILABLE" })
    assert.throws(() => decryptStoredPin(blob, null), { code: "WALLET_PIN_UNAVAILABLE" })

    // Wrong or missing BERGD_WALLET_SECRET fails even with correct token
    process.env.BERGD_WALLET_SECRET = "wrong-server-secret"
    assert.throws(() => decryptStoredPin(blob, tokA), { code: "WALLET_PIN_UNAVAILABLE" })
    delete process.env.BERGD_WALLET_SECRET
    assert.throws(() => decryptStoredPin(blob, tokA), { code: "WALLET_PIN_UNAVAILABLE" })

    // Standalone v1 fallback without rawToken
    process.env.BERGD_WALLET_SECRET = "server-secret-value-for-v3"
    const v1 = encryptPinForStorage("2580", null)
    assert.ok(v1.startsWith("v1."))
    assert.equal(decryptStoredPin(v1), "2580")
  } finally {
    delete process.env.BERGD_WALLET_SECRET
  }
})
