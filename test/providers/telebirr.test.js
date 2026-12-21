import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  encryptOAEP,
  encryptPKCS1,
  encryptPinET,
  hmacSHA256,
} from "../../src/providers/telebirr/crypto.js"
import { isSuccessCode, SESSION_EXPIRED_CODES } from "../../src/providers/telebirr/helpers.js"
import { extractTxnId, TelebirrClient } from "../../src/providers/telebirr/client.js"
import { clearConfigCache } from "../../src/core/config.js"

let tmpConfigPath

test.before(() => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-telebirr-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfigPath, JSON.stringify({ providers: { telebirr: {}, cbe: {} } }))
  process.env.BERGD_CONFIG_PATH = tmpConfigPath
  clearConfigCache()
})

test.after(() => {
  try {
    if (tmpConfigPath && fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath)
  } catch {}
  delete process.env.BERGD_CONFIG_PATH
  clearConfigCache()
})

test("telebirr crypto: RSA-OAEP encrypts random hex payloads", () => {
  const enc = encryptOAEP("a1b2c3d4e5f6")
  assert.ok(typeof enc === "string")
  assert.ok(enc.length > 50)
})

test("telebirr crypto: RSA-PKCS1 encrypts plain string payloads", () => {
  const enc = encryptPKCS1("test-field-123")
  assert.ok(typeof enc === "string")
  assert.ok(enc.length > 50)
})

test("telebirr crypto: encryptPinET formats and encrypts PIN with timestamp", () => {
  const ts = String(Date.now())
  const enc = encryptPinET("1234", ts)
  assert.ok(typeof enc === "string")
  assert.ok(enc.length > 50)
})

test("telebirr crypto: hmacSHA256 generates lowercase hex signatures", () => {
  const sig = hmacSHA256("secret-key", '{"amount":"100"}')
  assert.match(sig, /^[0-9a-f]{64}$/)
})

test("telebirr helpers: success code and session expiration detectors", () => {
  assert.equal(isSuccessCode("0"), true)
  assert.equal(isSuccessCode("00000000"), true)
  assert.equal(isSuccessCode("SYS0000"), true)
  assert.equal(isSuccessCode("60720004"), false)
  assert.ok(SESSION_EXPIRED_CODES.includes("60720004"))
})

test("telebirr client: extractTxnId extracts credential code and order references", () => {
  const mockRes = {
    transactionCredentialCode: "CR12345678",
    prepayId: "PRE-9988",
  }
  const { txnId, orderRef } = extractTxnId(mockRes, "fallback")
  assert.equal(txnId, "CR12345678")
  assert.equal(orderRef, "PRE-9988")
})

test("telebirr client: error contracts for non-JSON and 5xx upstream responses", async () => {
  const client = new TelebirrClient({ baseUrl: "https://test.telebirr.local/api" })
  const originalFetch = globalThis.fetch

  // 1. Non-JSON response -> UPSTREAM_NON_JSON
  globalThis.fetch = async () => new Response("<html>Gateway Unavailable</html>", { status: 502, headers: { "Content-Type": "text/html" } })
  try {
    await assert.rejects(
      async () => client.makeRequest("test-endpoint", {}),
      { code: "UPSTREAM_NON_JSON", status: 502 }
    )
  } finally {
    globalThis.fetch = originalFetch
  }

  // 2. HTTP 500 JSON error -> UPSTREAM_HTTP_ERROR
  globalThis.fetch = async () => new Response(JSON.stringify({ responseCode: "500", responseDesc: "Internal System Error" }), { status: 500 })
  try {
    await assert.rejects(
      async () => client.makeRequest("test-endpoint", {}),
      { code: "UPSTREAM_HTTP_ERROR", status: 502 }
    )
  } finally {
    globalThis.fetch = originalFetch
  }

  // 3. isSessionError contract
  assert.equal(client.isSessionError({ responseCode: "60720004" }), true)
  assert.equal(client.isSessionError({ responseCode: "60700011" }), true)
  assert.equal(client.isSessionError({ responseCode: "app.token_mismatch" }), true)
  assert.equal(client.isSessionError({ responseCode: "0" }), false)
  assert.equal(client.isSessionError(null), false)
})

test("telebirr client: auto-reauth with PIN when session expired", async () => {
  const client = new TelebirrClient({
    baseUrl: "https://test.telebirr.local/api",
    phone: "0911223344",
    pin: "1234",
    token: "expired_token_abc",
  })
  const originalFetch = globalThis.fetch
  const calls = []

  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url)
    const body = JSON.parse(opts.body || "{}")
    calls.push({ url: urlStr, body })

    if (urlStr.includes("v1/pin/login")) {
      return new Response(
        JSON.stringify({
          responseCode: "0",
          responseDesc: "Login success",
          token: "new_fresh_token_xyz",
        }),
        { status: 200 },
      )
    }

    if (urlStr.includes("v1/queryBalance")) {
      if (body.token === "expired_token_abc") {
        return new Response(
          JSON.stringify({
            responseCode: "60720004",
            responseDesc: "Session expired",
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          responseCode: "0",
          responseDesc: "Operation success.",
          balance: "83.32",
        }),
        { status: 200 },
      )
    }

    return new Response(JSON.stringify({ responseCode: "0" }), { status: 200 })
  }

  try {
    const res = await client.queryBalance()
    assert.equal(res.responseCode, "0")
    assert.equal(res.balance, "83.32")
    assert.equal(client.getToken(), "new_fresh_token_xyz")
    assert.equal(calls.length, 3)
    assert.ok(calls[0].url.includes("v1/queryBalance"))
    assert.equal(calls[0].body.token, "expired_token_abc")
    assert.ok(calls[1].url.includes("v1/pin/login"))
    assert.ok(calls[2].url.includes("v1/queryBalance"))
    assert.equal(calls[2].body.token, "new_fresh_token_xyz")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("telebirr client: p2pTransfer auto-reauth with PIN when session expired", async () => {
  const client = new TelebirrClient({
    baseUrl: "https://test.telebirr.local/api",
    phone: "0911223344",
    token: "expired_token_abc",
  })
  const originalFetch = globalThis.fetch
  const calls = []

  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url)
    const body = JSON.parse(opts.body || "{}")
    calls.push({ url: urlStr, body })

    if (urlStr.includes("v1/pin/login")) {
      return new Response(
        JSON.stringify({
          responseCode: "0",
          responseDesc: "Login success",
          token: "new_fresh_token_xyz",
        }),
        { status: 200 },
      )
    }

    if (urlStr.includes("v1/p2pTransfer")) {
      if (body.token === "expired_token_abc") {
        return new Response(
          JSON.stringify({
            responseCode: "60720004",
            responseDesc: "Session expired",
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          responseCode: "0",
          responseDesc: "Transaction successful",
          transactionCredentialCode: "TX12345678",
        }),
        { status: 200 },
      )
    }

    return new Response(JSON.stringify({ responseCode: "0" }), { status: 200 })
  }

  try {
    const res = await client.p2pTransfer("0912345678", "1.00", "1234", "prepay-123")
    assert.equal(res.responseCode, "0")
    assert.equal(res.transactionCredentialCode, "TX12345678")
    assert.equal(client.getToken(), "new_fresh_token_xyz")
    assert.equal(calls.length, 3)
    assert.ok(calls[0].url.includes("v1/p2pTransfer"))
    assert.ok(calls[1].url.includes("v1/pin/login"))
    assert.ok(calls[2].url.includes("v1/p2pTransfer"))
    assert.equal(calls[2].body.token, "new_fresh_token_xyz")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("telebirr client: persist=false skips disk writes and getBankList caches upstream response", async () => {
  const client = new TelebirrClient({
    baseUrl: "https://test.telebirr.local/api",
    phone: "0911000000",
    token: "initial_token",
    deviceId: "dev_fixed_1",
  })

  // Snapshot config file before non-persisted mutations
  const before = fs.readFileSync(tmpConfigPath, "utf8")
  client.setToken("temp_token_no_persist", false)
  client.setPhone("0999888777", false)
  client.setDeviceId("dev_temp_2", false)
  const after = fs.readFileSync(tmpConfigPath, "utf8")
  assert.equal(after, before)
  assert.equal(client.getToken(), "temp_token_no_persist")
  assert.equal(client.getPhone(), "251999888777")
  assert.equal(client.getDeviceId(), "dev_temp_2")

  // getBankList caches upstream responses per instance
  const originalFetch = globalThis.fetch
  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    return new Response(
      JSON.stringify({
        responseCode: "0",
        bankList: [{ bankShortCode: "0003", bankName: "Commercial Bank of Ethiopia", bankCode: "CBE" }],
      }),
      { status: 200 },
    )
  }
  try {
    const first = await client.getBankList("2")
    const second = await client.getBankList("2")
    assert.equal(fetchCount, 1)
    assert.equal(first.length, 1)
    assert.equal(second[0].shortCode, "0003")
  } finally {
    globalThis.fetch = originalFetch
  }
})
