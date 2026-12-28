import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { APP_VERSION } from "../../src/core/utils.js"
import path from "node:path"
import os from "node:os"
import { startServer } from "../../src/server.js"
import { facade } from "../../src/core/facade.js"
import { loadConfig, saveConfig, clearConfigCache } from "../../src/core/config.js"
import { issueCallerToken, bindAccountToCallerToken } from "../../src/core/vault.js"

let server
let baseUrl
let tmpConfigPath
let origCbeToken
let origCbeAccount
let cbeRequirePassphrase = false
let lastCbeInternalBody = null
let lastCbeExternalBody = null
const realFetch = globalThis.fetch

test.before(async () => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-server-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfigPath, JSON.stringify({
    providers: {
      telebirr: {},
      // Explicit nulls keep the developer's real cbe-tui session out of tests.
      cbe: {
        accessToken: null,
        tokenIssuedAt: null,
        tokenExpiresIn: null,
        twoFactorToken: null,
        twoFactorValidTo: null,
        refreshToken: null,
        refreshTokenIssuedAt: null,
        refreshTokenExpiresIn: null,
        phone: null,
        accountNumber: null,
        deviceId: null,
      },
    },
    callerTokens: [],
  }))
  process.env.BERGD_CONFIG_PATH = tmpConfigPath
  clearConfigCache()

  origCbeToken = facade.cbe.token
  origCbeAccount = facade.cbe.accountNumber
  facade.cbe.setToken("cbe_integration_token_test")
  facade.cbe.accountNumber = "1000123456789"

  // Intercept upstream gateway traffic while preserving local test server requests
  globalThis.fetch = async (url, opts = {}) => {
    const urlStr = String(url)
    if (urlStr.includes("127.0.0.1") || urlStr.includes("localhost")) {
      return realFetch(url, opts)
    }

    if (urlStr.includes("v1/auth/sign-in/pin")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        accessToken: "interim_pin_token.jwe.part.aa.bb",
        accessTokenExpiresIn: 1200,
        refreshToken: "refresh_pin_token_1",
        refreshTokenExpiresIn: 1800,
        tfaRequired: true,
        user: { phone: "251911000000", fullName: "Abebe Kebede", customerId: "CBE9941028" },
      }), { status: 200 })
    }
    if (urlStr.includes("v1/auth/two-factor/request-token")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        verificationId: "vid_123",
        expiryTime: 300,
        passphraseConfigured: cbeRequirePassphrase,
      }), { status: 200 })
    }
    if (urlStr.includes("v1/auth/two-factor/validate")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        token: "cbe_device_token_99",
        validTo: "2027-04-25T00:00:00.000Z",
        verifyTokenWithPassphrase: cbeRequirePassphrase,
      }), { status: 200 })
    }
    if (urlStr.includes("verify-token-with-passphrase")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        accessToken: "cbe_session_after_passphrase",
        expiresIn: 1800,
      }), { status: 200 })
    }
    if (urlStr.includes("v1/auth/refresh-token")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        accessToken: "cbe_refreshed_session_token",
        accessTokenExpiresIn: 1800,
        refreshToken: "refresh_pin_token_2",
        refreshTokenExpiresIn: 1800,
      }), { status: 200 })
    }
    if (urlStr.includes("two-factor")) {
      return new Response(JSON.stringify({ status: "SUCCESS", token: "cbe_linked_token_99", accessToken: "cbe_linked_token_99" }), { status: 200 })
    }
    if (urlStr.includes("sendNewDeviceSms") || urlStr.includes("sendLoginSms")) {
      return new Response(JSON.stringify({ responseCode: "0", responseDesc: "OTP sent" }), { status: 200 })
    }
    if (urlStr.includes("v1/pin/login")) {
      return new Response(JSON.stringify({ responseCode: "0", token: "tb_pin_session_token_456" }), { status: 200 })
    }
    if (urlStr.includes("v1/login")) {
      return new Response(JSON.stringify({ responseCode: "0", token: "tb_mock_session_token_123" }), { status: 200 })
    }
    if (urlStr.includes("v1/queryBalance") || urlStr.includes("v1/queryMultiBalance")) {
      return new Response(JSON.stringify({ responseCode: "0", availableBalance: "900.00", balance: "900.00" }), { status: 200 })
    }
    if (urlStr.includes("getBankHolderName")) {
      return new Response(JSON.stringify({ responseCode: "0", accountHolderName: "Kassahun Desta" }), { status: 200 })
    }
    if (urlStr.includes("preTransferToBank")) {
      return new Response(JSON.stringify({ responseCode: "0", prepayId: "pre_bank_123", holderName: "Abebe Kebede", feeAmount: "5.00" }), { status: 200 })
    }
    if (urlStr.includes("transferToBank")) {
      return new Response(JSON.stringify({ responseCode: "0", transId: "TBANK9911", orderId: "pre_bank_123" }), { status: 200 })
    }
    if (urlStr.includes("accounts/info")) {
      return new Response(JSON.stringify({ status: "SUCCESS", accountHolderName: "Tigist Haile", accountCategory: "SAVING", currency: "ETB" }), { status: 200 })
    }
    if (urlStr.includes("accounts/mine")) {
      return new Response(JSON.stringify({
        status: "SUCCESS",
        accounts: [
          { accountNumber: "1000123456789", accountType: "SAVING", availableBalance: 45280.50, currency: "ETB" },
          { accountNumber: "1000998877665", accountType: "CURRENT", availableBalance: 128400.00, currency: "ETB" },
        ],
      }), { status: 200 })
    }
    if (urlStr.includes("internal-a2a")) {
      lastCbeInternalBody = JSON.parse(opts.body || "{}")
      return new Response(JSON.stringify({ status: "SUCCESS", transactionId: "FT99881122", amount: 100.00, currency: "ETB", fee: 0 }), { status: 200 })
    }
    if (urlStr.includes("external-bank") && opts.method === "POST") {
      lastCbeExternalBody = JSON.parse(opts.body || "{}")
      return new Response(JSON.stringify({ status: "SUCCESS", transactionId: "ET99881122", amount: 1500.00, currency: "ETB", fee: 5 }), { status: 200 })
    }
    if (urlStr.includes("transaction-detail")) {
      return new Response(JSON.stringify({ status: "SUCCESS", transactionId: "FT99281729", verified: true, amount: 2500.00, payer: "Tigist Haile" }), { status: 200 })
    }
    if (urlStr.includes("session") || urlStr.includes("token")) {
      return new Response(JSON.stringify({ status: "SUCCESS", accessToken: "jwt_mock_token" }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 })
  }

  server = await startServer({ port: 0, host: "127.0.0.1", logRequests: false })
  const actualPort = server.address().port
  baseUrl = `http://127.0.0.1:${actualPort}`
})

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  globalThis.fetch = realFetch
  facade.cbe.setToken(origCbeToken)
  facade.cbe.accountNumber = origCbeAccount
  facade.syncClients()
  try {
    if (tmpConfigPath && fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath)
  } catch {}
  delete process.env.BERGD_CONFIG_PATH
  clearConfigCache()
})

test("server integration: GET /health returns multi-provider status", async () => {
  const resp = await fetch(`${baseUrl}/health`)
  assert.equal(resp.status, 200)
  const json = await resp.json()
  assert.equal(json.success, true)
  assert.equal(json.status, 200)
  assert.ok(json.data.service.startsWith("bergd-api/"))
  assert.equal(json.data.version, APP_VERSION)
  assert.equal(json.data.service, `bergd-api/${APP_VERSION}`)
  assert.ok(json.data.providers.telebirr)
  assert.ok(json.data.providers.cbe)
  assert.equal(json.data.providers.cbe.authenticated, true)
  assert.equal(typeof json.data.deployment.linkedTokens, "number")
  assert.equal(typeof json.data.deployment.unlinkedTokens, "number")
  assert.equal(typeof json.data.deployment.revokedTokens, "number")
})

test("server integration: GET / returns endpoint discovery catalog", async () => {
  const resp = await fetch(`${baseUrl}/`)
  assert.equal(resp.status, 200)
  const json = await resp.json()
  assert.ok(json.service.startsWith("bergd-api/"))
  assert.equal(json.version, APP_VERSION)
  assert.equal(json.service, `bergd-api/${APP_VERSION}`)
  assert.ok(json.endpoints.unified)
  assert.ok(json.endpoints.telebirr)
  assert.ok(json.endpoints.cbe)
})

test("server integration: OPTIONS request returns CORS headers with X-Provider", async () => {
  const resp = await fetch(`${baseUrl}/api/balance`, { method: "OPTIONS" })
  assert.equal(resp.status, 204)
  const allowHeaders = resp.headers.get("access-control-allow-headers") || ""
  assert.ok(allowHeaders.includes("X-Provider"))
})

function createTestCallerToken(name, { scopes = ["read", "send", "receive", "bank"], provider = null } = {}) {
  const { token, record } = issueCallerToken({ name, scopes, provider })
  const cfg = loadConfig()
  saveConfig({ callerTokens: [...(cfg.callerTokens || []), record] })
  return token
}

function createLinkedCallerToken(name, provider, accountData, scopes = ["read", "send", "receive", "bank"]) {
  const token = createTestCallerToken(name, { scopes, provider })
  bindAccountToCallerToken({
    tokenCandidate: token,
    provider,
    accountData,
    defaultName: name,
    scopes,
  })
  return token
}

test("server integration: caller token authentication and 1-token-1-account linking", async () => {
  // 1. Unauthenticated request to banking endpoint must fail closed with 401 AUTH_REQUIRED
  const unauthBal = await fetch(`${baseUrl}/api/balance`)
  assert.equal(unauthBal.status, 401)
  assert.equal((await unauthBal.json()).code, "AUTH_REQUIRED")

  // 2. Register an unbound caller token (same mechanism as 'npm run auth')
  const token = createTestCallerToken("pos-client", { scopes: ["read", "send", "receive"] })

  // 3. Query balance before linking must fail with 401 ACCOUNT_NOT_LINKED
  const unlinkedResp = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(unlinkedResp.status, 401)
  const unlinkedJson = await unlinkedResp.json()
  assert.equal(unlinkedJson.status, 401)
  assert.equal(unlinkedJson.code, "ACCOUNT_NOT_LINKED")

  // 4. Real CBE auth chain: PIN issues the interim bearer and auto-sends OTP
  const pinResp = await fetch(`${baseUrl}/api/cbe/session/pin`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ phone: "0911000000", pin: "1234" }),
  })
  assert.equal(pinResp.status, 200)
  const pinJson = await pinResp.json()
  assert.equal(pinJson.data.otpRequired, true)
  assert.equal(pinJson.data.otpSent, true)
  assert.equal(pinJson.data.verificationId, "vid_123")
  assert.equal(pinJson.data.authenticated, false)
  assert.equal(pinJson.data.interim, true)

  // 5. OTP validate returns the 6-month device token; the interim PIN token is
  // adopted as the session bearer for the caller token.
  const linkResp = await fetch(`${baseUrl}/api/cbe/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ verificationId: pinJson.data.verificationId, otp: "654321" }),
  })
  assert.equal(linkResp.status, 200)
  const linkJson = await linkResp.json()
  assert.equal(linkJson.data.authenticated, true)
  assert.equal(linkJson.data.twoFactorTokenPresent, true)

  // 6. Query balance with caller token (now bound to CBE)
  const balResp = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(balResp.status, 200)
  const balJson = await balResp.json()
  assert.equal(balJson.status, 200)
  assert.equal(balJson.data.provider, "cbe")
  assert.equal(balJson.data.totalBalance, 173680.5)

  // 7. Attempting Telebirr-only endpoint with CBE token returns 400 PROVIDER_MISMATCH
  const mismatchResp = await fetch(`${baseUrl}/api/money/recents`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  })
  assert.equal(mismatchResp.status, 400)
  const mismatchJson = await mismatchResp.json()
  assert.equal(mismatchJson.status, 400)
  assert.equal(mismatchJson.code, "PROVIDER_MISMATCH")
})

test("server integration: CBE passphrase, refresh, trusted device and logout", async () => {
  const token = createTestCallerToken("cbe-full-flow")
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  }

  cbeRequirePassphrase = true
  try {
    const pinResp = await fetch(`${baseUrl}/api/cbe/session/pin`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ phone: "0911000000", pin: "1234" }),
    })
    assert.equal(pinResp.status, 200)
    const pinJson = await pinResp.json()
    assert.equal(pinJson.data.passphraseConfigured, true)
    assert.equal(pinJson.data.verificationId, "vid_123")

    const otpResp = await fetch(`${baseUrl}/api/cbe/session/otp/verify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ verificationId: pinJson.data.verificationId, otp: "654321" }),
    })
    assert.equal(otpResp.status, 200)
    const otpJson = await otpResp.json()
    assert.equal(otpJson.data.passphraseRequired, true)
    assert.equal(otpJson.data.authenticated, false)
    assert.equal(otpJson.data.twoFactorTokenPresent, true)

    // The caller token is not linked to a session until the passphrase step.
    const beforePass = await fetch(`${baseUrl}/api/balance`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(beforePass.status, 401)

    const passResp = await fetch(`${baseUrl}/api/cbe/session/passphrase`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ passphrase: "correct horse battery staple" }),
    })
    assert.equal(passResp.status, 200)
    const passJson = await passResp.json()
    assert.equal(passJson.data.authenticated, true)
    assert.equal(passJson.data.passphraseVerified, true)
    assert.equal(passJson.data.accountNumber, "1000123456789")
  } finally {
    cbeRequirePassphrase = false
  }

  // Refresh exchanges the 30-minute refresh token for a new session bearer.
  const refreshResp = await fetch(`${baseUrl}/api/cbe/session/refresh`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(refreshResp.status, 200)
  const refreshJson = await refreshResp.json()
  assert.equal(refreshJson.data.refreshed, true)
  assert.equal(refreshJson.data.authenticated, true)

  const balAfterRefresh = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(balAfterRefresh.status, 200)

  // Logout keeps the 6-month device token, so the next PIN sign-in is trusted.
  const logoutResp = await fetch(`${baseUrl}/api/cbe/session/logout`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(logoutResp.status, 200)

  const afterLogout = await fetch(`${baseUrl}/api/cbe/session`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const afterLogoutJson = await afterLogout.json()
  assert.equal(afterLogoutJson.data.authenticated, false)
  assert.equal(afterLogoutJson.data.twoFactorTokenPresent, true)

  const trustedPin = await fetch(`${baseUrl}/api/cbe/session/pin`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ phone: "0911000000", pin: "1234" }),
  })
  assert.equal(trustedPin.status, 200)
  const trustedPinJson = await trustedPin.json()
  assert.equal(trustedPinJson.data.authenticated, true)
  assert.equal(trustedPinJson.data.deviceTrusted, true)
  assert.equal(trustedPinJson.data.otpRequired, false)
  assert.equal(trustedPinJson.message.includes("Trusted device"), true)

  const trustedBalance = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(trustedBalance.status, 200)

  // forgetDevice is the explicit "stop trusting this install" action.
  const forgetResp = await fetch(`${baseUrl}/api/cbe/session/logout`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ forgetDevice: true }),
  })
  assert.equal(forgetResp.status, 200)

  const forgotten = await fetch(`${baseUrl}/api/cbe/session`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const forgottenJson = await forgotten.json()
  assert.equal(forgottenJson.data.authenticated, false)
  assert.equal(forgottenJson.data.twoFactorTokenPresent, false)
})

test("server integration: CBE OTP verify requires the PIN interim bearer", async () => {
  const token = createTestCallerToken("cbe-no-pin")
  const resp = await fetch(`${baseUrl}/api/cbe/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ verificationId: "vid_123", otp: "654321" }),
  })
  assert.equal(resp.status, 409)
  const json = await resp.json()
  assert.equal(json.code, "INTERIM_TOKEN_REQUIRED")
})

test("server integration: Telebirr OTP request remembers phone for verify", async () => {
  // 1. Provision a caller token
  const token = createTestCallerToken("telebirr-pos", { scopes: ["read", "send", "receive"] })

  // 2. Request OTP with phone
  const reqResp = await fetch(`${baseUrl}/api/telebirr/session/otp/request`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ phone: "0911223344" }),
  })
  assert.equal(reqResp.status, 200)

  // 3. Verify OTP WITHOUT re-entering phone in the body
  const verifyResp = await fetch(`${baseUrl}/api/telebirr/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ otp: "123456", pin: "123456" }),
  })
  assert.equal(verifyResp.status, 200)
  const verifyJson = await verifyResp.json()
  assert.equal(verifyJson.success, true)
  assert.equal(verifyJson.data.provider, "telebirr")
  assert.equal(verifyJson.data.pinStored, true)
  assert.ok(verifyJson.data.phone.includes("3344"))

  // Verify the PIN is stored encrypted with v3 (dual-key when BERGD_WALLET_SECRET is set) or v2, never plaintext
  const saved = JSON.parse(fs.readFileSync(tmpConfigPath, "utf8"))
  const rec = saved.callerTokens.find((t) => t.name === "telebirr-pos")
  const expectedPrefix = process.env.BERGD_WALLET_SECRET ? "v3." : "v2."
  assert.ok(rec?.account?.pinEnc?.startsWith(expectedPrefix))
  assert.equal(rec?.account?.pin, undefined)

  // Verify Telebirr logout clears token and pinEnc on the caller token while preserving deviceId
  const logoutResp = await fetch(`${baseUrl}/api/telebirr/session/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(logoutResp.status, 200)
  const afterLogout = JSON.parse(fs.readFileSync(tmpConfigPath, "utf8")).callerTokens.find((t) => t.name === "telebirr-pos")
  assert.equal(afterLogout?.account?.token, null)
  assert.equal(afterLogout?.account?.pinEnc, null)
  assert.ok(afterLogout?.account?.deviceId)
})

test("server integration: CBE specific endpoints", async () => {
  const cbeToken = createLinkedCallerToken("cbe-specific-client", "cbe", {
    accountNumber: "1000123456789",
    accessToken: "cbe_integration_token_test",
    phone: "251911000000",
  })
  const authHeaders = { Authorization: `Bearer ${cbeToken}` }

  // Session
  const sessionResp = await fetch(`${baseUrl}/api/cbe/session`, { headers: authHeaders })
  assert.equal(sessionResp.status, 200)
  const sessionJson = await sessionResp.json()
  assert.equal(sessionJson.data.provider, "cbe")

  // Name Lookup
  const lookupResp = await fetch(`${baseUrl}/api/cbe/accounts/lookup/1000987654321`, { headers: authHeaders })
  assert.equal(lookupResp.status, 200)
  const lookupJson = await lookupResp.json()
  assert.equal(lookupJson.data.accountHolderName, "Tigist Haile")

  // Accounts
  const accResp = await fetch(`${baseUrl}/api/cbe/accounts`, { headers: authHeaders })
  assert.equal(accResp.status, 200)
  const accJson = await accResp.json()
  assert.ok(accJson.data.accounts.length >= 2)

  // Removed non-core CBE routes return 404
  const atmResp = await fetch(`${baseUrl}/api/cbe/atm/withdraw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ account: "1000123456789", amount: 500 }),
  })
  assert.equal(atmResp.status, 404)
  assert.equal((await atmResp.json()).code, "ROUTE_NOT_FOUND")

  const forexResp = await fetch(`${baseUrl}/api/cbe/forex`, { headers: authHeaders })
  assert.equal(forexResp.status, 404)
  assert.equal((await forexResp.json()).code, "ROUTE_NOT_FOUND")

  // Receipt
  const rcptResp = await fetch(`${baseUrl}/api/cbe/receipt/FT99281729`, { headers: authHeaders })
  assert.equal(rcptResp.status, 200)
  const rcptJson = await rcptResp.json()
  assert.equal(rcptJson.data.verified, true)
})

test("server integration: Unified banking endpoints with caller tokens", async () => {
  const cbeToken = createLinkedCallerToken("unified-cbe", "cbe", {
    accountNumber: "1000123456789",
    accessToken: "cbe_integration_token_test",
    phone: "251911000000",
  })
  const cbeHeaders = { Authorization: `Bearer ${cbeToken}` }

  const tbToken = createLinkedCallerToken("unified-tb", "telebirr", {
    phone: "251911223344",
    token: "tb_mock_session_token_123",
  })
  const tbHeaders = { Authorization: `Bearer ${tbToken}` }

  // 1. Smart Quote for 13-digit CBE account
  const quoteResp = await fetch(`${baseUrl}/api/money/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ to: "1000987654321", amount: "100.00" }),
  })
  assert.equal(quoteResp.status, 200)
  const quoteJson = await quoteResp.json()
  assert.equal(quoteJson.data.provider, "cbe")
  assert.equal(quoteJson.data.recipientName, "Tigist Haile")

  // 2. Smart Send Money for 13-digit CBE account
  const sendResp = await fetch(`${baseUrl}/api/money/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ to: "1000987654321", amount: "100.00", note: "Lunch" }),
  })
  assert.equal(sendResp.status, 200)
  const sendJson = await sendResp.json()
  assert.equal(sendJson.data.provider, "cbe")
  assert.ok(sendJson.data.txnId.startsWith("FT"))
  assert.deepEqual(lastCbeInternalBody, {
    sourceAccountNumber: "1000123456789",
    destinationAccount: "1000987654321",
    remarks: "Lunch",
    amount: 100,
    additionalData: null,
  })

  // 3. Multi-Method Receive Money: Receipt Verification (CBE)
  const recvReceiptResp = await fetch(`${baseUrl}/api/money/receive`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ method: "receipt", txnId: "FT99281729", amount: "2500.00" }),
  })
  assert.equal(recvReceiptResp.status, 200)
  const recvReceiptJson = await recvReceiptResp.json()
  assert.equal(recvReceiptJson.data.verified, true)
  assert.equal(recvReceiptJson.data.provider, "cbe")
  assert.equal(recvReceiptJson.data.amount, "2500.00")

  // 4. Quick Verify Endpoint (/api/money/verify)
  const verifyPayResp = await fetch(`${baseUrl}/api/money/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ txnId: "FT99281729" }),
  })
  assert.equal(verifyPayResp.status, 200)
  const verifyPayJson = await verifyPayResp.json()
  assert.equal(verifyPayJson.data.verified, true)

  // 5. Banks Directory (automatically pinned to caller token's provider)
  const banksResp = await fetch(`${baseUrl}/api/banks`, { headers: cbeHeaders })
  assert.equal(banksResp.status, 200)
  const banksJson = await banksResp.json()
  assert.ok(banksJson.data.banks.length > 5)

  const tbBanksResp = await fetch(`${baseUrl}/api/banks`, { headers: tbHeaders })
  assert.equal(tbBanksResp.status, 200)
  const tbBanksJson = await tbBanksResp.json()
  assert.ok(tbBanksJson.data.banks.length > 5)

  // 6. Interbank Verification (CBE)
  const verifyResp = await fetch(`${baseUrl}/api/banks/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ accountNo: "1000987654321" }),
  })
  assert.equal(verifyResp.status, 200)
  const verifyJson = await verifyResp.json()
  assert.equal(verifyJson.data.provider, "cbe")
  assert.equal(verifyJson.data.holderName, "Tigist Haile")

  // 7. Telebirr EthSwitch Verification
  const tbVerifyResp = await fetch(`${baseUrl}/api/banks/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...tbHeaders },
    body: JSON.stringify({ accountNo: "1000123456789", bankCode: "CBE" }),
  })
  assert.equal(tbVerifyResp.status, 200)
  const tbVerifyJson = await tbVerifyResp.json()
  assert.equal(tbVerifyJson.data.provider, "telebirr")
  assert.ok(tbVerifyJson.data.holderName)
  assert.equal(tbVerifyJson.data.category, "EXTERNAL_BANK")

  // 8. Unified Interbank Transfer (/api/money/bank/send works for both CBE and Telebirr)
  const cbeBankSendResp = await fetch(`${baseUrl}/api/money/bank/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...cbeHeaders },
    body: JSON.stringify({ bankCode: "AWASH", accountNo: "0132049102", amount: "1500.00", remarks: "Supplier payment" }),
  })
  assert.equal(cbeBankSendResp.status, 200)
  const cbeBankSendJson = await cbeBankSendResp.json()
  assert.equal(cbeBankSendJson.data.provider, "cbe")
  assert.equal(cbeBankSendJson.data.bank, "AWASH")
  assert.equal(cbeBankSendJson.data.transferType, "EXTERNAL_BANK")
  assert.deepEqual(lastCbeExternalBody, {
    sourceAccountNumber: "1000123456789",
    destinationBankCode: "AWASH",
    destinationAccount: "0132049102",
    remarks: "Supplier payment",
    amount: 1500,
  })

  const tbBankSendResp = await fetch(`${baseUrl}/api/money/bank/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...tbHeaders },
    body: JSON.stringify({ bankCode: "CBE", accountNo: "1000123456789", amount: "50.00", pin: "1234" }),
  })
  assert.equal(tbBankSendResp.status, 200)
  const tbBankSendJson = await tbBankSendResp.json()
  assert.equal(tbBankSendJson.data.provider, "telebirr")
  assert.equal(tbBankSendJson.data.bank, "0003")
  assert.equal(tbBankSendJson.data.transferType, "EXTERNAL_BANK")

  // 9. Upstream rejection on preTransferToBank surfaces HTTP 400 (not 500)
  const origMock = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("preTransferToBank")) {
      return new Response(JSON.stringify({ responseCode: "P2P047", responseDesc: "Insufficient balance" }), { status: 200 })
    }
    return origMock(url, opts)
  }
  try {
    const failResp = await fetch(`${baseUrl}/api/money/bank/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tbHeaders },
      body: JSON.stringify({ bankCode: "CBE", accountNo: "1000123456789", amount: "999999.00", pin: "1234" }),
    })
    assert.equal(failResp.status, 400)
    const failJson = await failResp.json()
    assert.equal(failJson.code, "P2P047")
  } finally {
    globalThis.fetch = origMock
  }
})

test("server integration: error contracts (404 ROUTE_NOT_FOUND, 400 BAD_JSON, 401 CALLER_TOKEN_INVALID)", async () => {
  const cbeToken = createLinkedCallerToken("error-contracts-cbe", "cbe", {
    accountNumber: "1000123456789",
    accessToken: "cbe_integration_token_test",
    phone: "251911000000",
  })
  const authHeaders = { Authorization: `Bearer ${cbeToken}` }

  // 1. Unknown route & removed /api/auth/tokens -> 404
  const notFoundResp = await fetch(`${baseUrl}/api/nonexistent-route`, { headers: authHeaders })
  assert.equal(notFoundResp.status, 404)
  const notFoundJson = await notFoundResp.json()
  assert.equal(notFoundJson.status, 404)
  assert.equal(notFoundJson.code, "ROUTE_NOT_FOUND")

  const removedTokensRoute = await fetch(`${baseUrl}/api/auth/tokens`, { headers: authHeaders })
  assert.equal(removedTokensRoute.status, 404)

  // 2. Malformed JSON -> 400
  const badJsonResp = await fetch(`${baseUrl}/api/money/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: "{invalid-json",
  })
  assert.equal(badJsonResp.status, 400)
  const badJson = await badJsonResp.json()
  assert.equal(badJson.status, 400)
  assert.equal(badJson.code, "BAD_JSON")

  // Invalid non-bgd credential -> 401 UNAUTHORIZED (never falls through to anonymous)
  const badKeyResp = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: "Bearer random_wrong_key" },
  })
  assert.equal(badKeyResp.status, 401)
  assert.equal((await badKeyResp.json()).code, "UNAUTHORIZED")

  // 3. Invalid caller token -> 401
  const invalidTokenResp = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: "Bearer bgd_invalid_random_token_123456" },
  })
  assert.equal(invalidTokenResp.status, 401)
  const invalidTokenJson = await invalidTokenResp.json()
  assert.equal(invalidTokenJson.status, 401)
  assert.equal(invalidTokenJson.code, "CALLER_TOKEN_INVALID")

  // 4. Telebirr-scoped caller token requesting a CBE history reference -> 400 PROVIDER_MISMATCH
  const tbToken = createTestCallerToken("tb-mismatch", { provider: "telebirr", scopes: ["read"] })
  await fetch(`${baseUrl}/api/telebirr/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tbToken}`,
    },
    body: JSON.stringify({ phone: "0911223344", otp: "123456" }),
  })
  const mismatchResp = await fetch(`${baseUrl}/api/history/FT12345678`, {
    headers: { Authorization: `Bearer ${tbToken}` },
  })
  assert.equal(mismatchResp.status, 400)
  const mismatchJson = await mismatchResp.json()
  assert.equal(mismatchJson.code, "PROVIDER_MISMATCH")

  // 4b. CBE caller token accepts v2- mbreciept token on /api/history/:id and surfaces receipt timeouts as 504
  const cbeHistoryResp = await fetch(`${baseUrl}/api/history/v2-hfHCxTest123`, { headers: authHeaders })
  assert.equal(cbeHistoryResp.status, 200)

  const tbV2Mismatch = await fetch(`${baseUrl}/api/history/v2-hfHCxTest123`, {
    headers: { Authorization: `Bearer ${tbToken}` },
  })
  assert.equal(tbV2Mismatch.status, 400)
  assert.equal((await tbV2Mismatch.json()).code, "PROVIDER_MISMATCH")

  const origMockFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("transaction-detail")) {
      const err = new Error("The operation was aborted due to timeout")
      err.name = "TimeoutError"
      throw err
    }
    return origMockFetch(url, opts)
  }
  try {
    const timeoutResp = await fetch(`${baseUrl}/api/money/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ txnId: "v2-hfHCxTimeoutTest" }),
    })
    assert.equal(timeoutResp.status, 504)
    const timeoutJson = await timeoutResp.json()
    assert.equal(timeoutJson.code, "UPSTREAM_TIMEOUT")
  } finally {
    globalThis.fetch = origMockFetch
  }

  // 5. Non-signup session read endpoints still fail closed with 401 AUTH_REQUIRED when no token is sent
  const noAuthSession = await fetch(`${baseUrl}/api/telebirr/session`)
  assert.equal(noAuthSession.status, 401)
  assert.equal((await noAuthSession.json()).code, "AUTH_REQUIRED")
  const noAuthCbeSession = await fetch(`${baseUrl}/api/cbe/session`)
  assert.equal(noAuthCbeSession.status, 401)
  assert.equal((await noAuthCbeSession.json()).code, "AUTH_REQUIRED")
})

test("server integration: Telebirr bank-verified HTTP signup issues a bgd_ token on OTP request", async () => {
  // 1. Request OTP without any Authorization header -> issues unlinked bgd_... token
  const reqResp = await fetch(`${baseUrl}/api/telebirr/session/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "0912345678", name: "http-tb-shop", scopes: ["read", "send"] }),
  })
  assert.equal(reqResp.status, 200)
  const reqJson = await reqResp.json()
  const tbSignupToken = reqJson.token
  assert.ok(tbSignupToken?.startsWith("bgd_"))
  assert.equal(reqJson.data.token, tbSignupToken)
  assert.equal(reqJson.data.isNewToken, true)
  assert.equal(reqJson.data.authenticated, false)

  // Unlinked token cannot call banking endpoints yet
  const unlinkedBal = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${tbSignupToken}` },
  })
  assert.equal(unlinkedBal.status, 401)
  assert.equal((await unlinkedBal.json()).code, "ACCOUNT_NOT_LINKED")

  // 2. OTP verify without Authorization fails closed with 401 AUTH_REQUIRED
  const missingAuthVerify = await fetch(`${baseUrl}/api/telebirr/session/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ otp: "123456" }),
  })
  assert.equal(missingAuthVerify.status, 401)
  assert.equal((await missingAuthVerify.json()).code, "AUTH_REQUIRED")

  // 3. Reject invalid scopes before linking
  const badScopeResp = await fetch(`${baseUrl}/api/telebirr/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tbSignupToken}`,
    },
    body: JSON.stringify({ otp: "123456", scopes: ["bogus"] }),
  })
  assert.equal(badScopeResp.status, 400)
  assert.equal((await badScopeResp.json()).code, "INVALID_SCOPES")

  // 4. Verify OTP with the bgd_... token -> links account + token-bound PIN custody
  const verifyResp = await fetch(`${baseUrl}/api/telebirr/session/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tbSignupToken}`,
    },
    body: JSON.stringify({
      otp: "123456",
      pin: "654321",
    }),
  })
  assert.equal(verifyResp.status, 200)
  const verifyJson = await verifyResp.json()
  assert.equal(verifyJson.token, tbSignupToken)
  assert.equal(verifyJson.data.token, tbSignupToken)
  assert.equal(verifyJson.data.isNewToken, false)
  assert.equal(verifyJson.data.provider, "telebirr")
  assert.deepEqual(verifyJson.data.scopes, ["read", "send"])
  assert.equal(verifyJson.data.pinStored, true)

  const saved = JSON.parse(fs.readFileSync(tmpConfigPath, "utf8"))
  const rec = saved.callerTokens.find((t) => t.name === "http-tb-shop")
  const expectedPrefix = process.env.BERGD_WALLET_SECRET ? "v3." : "v2."
  assert.ok(rec?.account?.pinEnc?.startsWith(expectedPrefix))

  // 5. Linked token works immediately on authenticated banking routes
  const balResp = await fetch(`${baseUrl}/api/balance`, {
    headers: { Authorization: `Bearer ${tbSignupToken}` },
  })
  assert.equal(balResp.status, 200)
  const balJson = await balResp.json()
  assert.equal(balJson.data.provider, "telebirr")

  // 6. Direct PIN HTTP login without prior token also issues a bound bgd_... token on Telebirr success
  const pinResp = await fetch(`${baseUrl}/api/telebirr/session/pin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "0922334455", pin: "246810", name: "http-tb-pin" }),
  })
  assert.equal(pinResp.status, 200)
  const pinJson = await pinResp.json()
  assert.ok(pinJson.token.startsWith("bgd_"))
  assert.equal(pinJson.data.isNewToken, true)
  assert.equal(pinJson.data.pinStored, true)
})

test("server integration: CBE HTTP signup issues an unlinked bgd_ token on PIN and links after OTP + passphrase", async () => {
  const beforeCount = JSON.parse(fs.readFileSync(tmpConfigPath, "utf8")).callerTokens.length
  cbeRequirePassphrase = true
  try {
    // 1. PIN login without Authorization -> issues unlinked bgd_... token and sends OTP
    const pinResp = await fetch(`${baseUrl}/api/cbe/session/pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "0911000001",
        pin: "1234",
        name: "http-cbe-pos",
        scopes: ["read", "send"],
      }),
    })
    assert.equal(pinResp.status, 200)
    const pinJson = await pinResp.json()
    const cbeSignupToken = pinJson.token
    assert.ok(cbeSignupToken?.startsWith("bgd_"))
    assert.equal(pinJson.data.token, cbeSignupToken)
    assert.equal(pinJson.data.isNewToken, true)
    assert.equal(pinJson.data.otpRequired, true)
    assert.equal(JSON.parse(fs.readFileSync(tmpConfigPath, "utf8")).callerTokens.length, beforeCount + 1)

    // Unlinked token cannot access banking endpoints yet
    const unlinkedBal = await fetch(`${baseUrl}/api/balance`, {
      headers: { Authorization: `Bearer ${cbeSignupToken}` },
    })
    assert.equal(unlinkedBal.status, 401)
    assert.equal((await unlinkedBal.json()).code, "ACCOUNT_NOT_LINKED")

    // 2. OTP verify with the bgd_... token -> stores device trust, requires passphrase
    const otpResp = await fetch(`${baseUrl}/api/cbe/session/otp/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cbeSignupToken}`,
      },
      body: JSON.stringify({
        verificationId: pinJson.data.verificationId,
        otp: "654321",
      }),
    })
    assert.equal(otpResp.status, 200)
    const otpJson = await otpResp.json()
    assert.equal(otpJson.token, undefined)
    assert.equal(otpJson.data.passphraseRequired, true)

    // Still unlinked until passphrase succeeds
    const stillUnlinked = await fetch(`${baseUrl}/api/balance`, {
      headers: { Authorization: `Bearer ${cbeSignupToken}` },
    })
    assert.equal(stillUnlinked.status, 401)
    assert.equal((await stillUnlinked.json()).code, "ACCOUNT_NOT_LINKED")

    // 3. Passphrase verify with the bgd_... token -> completes auth and links the token
    const passResp = await fetch(`${baseUrl}/api/cbe/session/passphrase`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cbeSignupToken}`,
      },
      body: JSON.stringify({
        passphrase: "correct horse battery staple",
      }),
    })
    assert.equal(passResp.status, 200)
    const passJson = await passResp.json()
    assert.equal(passJson.token, cbeSignupToken)
    assert.equal(passJson.data.token, cbeSignupToken)
    assert.equal(passJson.data.isNewToken, false)
    assert.equal(passJson.data.authenticated, true)
    assert.equal(passJson.data.passphraseVerified, true)
    assert.deepEqual(passJson.data.scopes, ["read", "send"])
    assert.equal(JSON.parse(fs.readFileSync(tmpConfigPath, "utf8")).callerTokens.length, beforeCount + 1)

    // 4. Linked token works immediately on authenticated CBE routes
    const balResp = await fetch(`${baseUrl}/api/balance`, {
      headers: { Authorization: `Bearer ${cbeSignupToken}` },
    })
    assert.equal(balResp.status, 200)
    const balJson = await balResp.json()
    assert.equal(balJson.data.provider, "cbe")
    assert.equal(balJson.data.totalBalance, 173680.5)
  } finally {
    cbeRequirePassphrase = false
  }
})

test("server integration: /api/cbe/raw and /api/telebirr/raw enforce raw scope and validate requests", async () => {
  const cbeNoRaw = createLinkedCallerToken("cbe-no-raw", "cbe", {
    accountNumber: "1000123456789",
    accessToken: "cbe_session_tok",
    twoFactorToken: "cbe_2fa_raw_test",
    phone: "251911000000",
  })
  const cbeRaw = createLinkedCallerToken("cbe-with-raw", "cbe", {
    accountNumber: "1000123456789",
    accessToken: "cbe_session_tok",
    twoFactorToken: "cbe_2fa_raw_test",
    phone: "251911000000",
  }, ["read", "raw"])
  const tbNoRaw = createLinkedCallerToken("tb-no-raw", "telebirr", {
    phone: "251911223344",
    token: "tb_mock_session_token_raw",
  })
  const tbRaw = createLinkedCallerToken("tb-with-raw", "telebirr", {
    phone: "251911223344",
    token: "tb_mock_session_token_raw",
  }, ["read", "raw"])

  // 1. Default scopes fail closed with 403 SCOPE_REQUIRED
  const denyCbe = await fetch(`${baseUrl}/api/cbe/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeNoRaw}` },
    body: JSON.stringify({ endpoint: "v1/accounts" }),
  })
  assert.equal(denyCbe.status, 403)
  assert.equal((await denyCbe.json()).code, "SCOPE_REQUIRED")

  const denyTb = await fetch(`${baseUrl}/api/telebirr/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tbNoRaw}` },
    body: JSON.stringify({ endpoint: "v1/queryBalance", body: {} }),
  })
  assert.equal(denyTb.status, 403)
  assert.equal((await denyTb.json()).code, "SCOPE_REQUIRED")

  // 2. Provider mismatch rejects cross-provider calls even with raw scope
  const wrongProviderCbe = await fetch(`${baseUrl}/api/cbe/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tbRaw}` },
    body: JSON.stringify({ endpoint: "v1/accounts" }),
  })
  assert.equal(wrongProviderCbe.status, 400)
  assert.equal((await wrongProviderCbe.json()).code, "PROVIDER_MISMATCH")

  // 3. Input validation errors return 400
  const missingEp = await fetch(`${baseUrl}/api/cbe/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeRaw}` },
    body: JSON.stringify({}),
  })
  assert.equal(missingEp.status, 400)
  assert.equal((await missingEp.json()).code, "INVALID_ENDPOINT")

  const badEp = await fetch(`${baseUrl}/api/cbe/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeRaw}` },
    body: JSON.stringify({ endpoint: "https://evil.example/v1/accounts" }),
  })
  assert.equal(badEp.status, 400)
  assert.equal((await badEp.json()).code, "BAD_ENDPOINT")

  const badMethod = await fetch(`${baseUrl}/api/cbe/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeRaw}` },
    body: JSON.stringify({ endpoint: "v1/accounts", method: "CONNECT" }),
  })
  assert.equal(badMethod.status, 400)
  assert.equal((await badMethod.json()).code, "BAD_METHOD")

  // 4. Valid CBE raw call forwards method, query, headers, and upstream JSON (plus ERROR propagation)
  const origMockFetch = globalThis.fetch
  const captured = []
  let forceCbeBizError = false
  globalThis.fetch = async (url, opts = {}) => {
    const urlStr = String(url)
    if (!urlStr.includes("127.0.0.1") && !urlStr.includes("localhost") && urlStr.includes("v1/custom/cbe-check")) {
      captured.push({ url: urlStr, method: opts.method || "GET", headers: opts.headers || {}, body: opts.body || null })
      if (forceCbeBizError) {
        return new Response(JSON.stringify({ status: "ERROR", message: "Feature disabled" }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: "SUCCESS", customFlag: true }), { status: 200 })
    }
    return origMockFetch(url, opts)
  }
  try {
    const okCbe = await fetch(`${baseUrl}/api/cbe/raw`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeRaw}` },
      body: JSON.stringify({ endpoint: "v1/custom/cbe-check", method: "GET", query: { tab: "limits" }, twoFactor: false }),
    })
    assert.equal(okCbe.status, 200)
    const okCbeJson = await okCbe.json()
    assert.equal(okCbeJson.data.customFlag, true)
    assert.ok(captured[0].url.includes("v1/custom/cbe-check?tab=limits"))
    assert.equal(captured[0].method, "GET")
    assert.equal(captured[0].headers["X-2FA-Token"], undefined)

    forceCbeBizError = true
    const errCbe = await fetch(`${baseUrl}/api/cbe/raw`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbeRaw}` },
      body: JSON.stringify({ endpoint: "v1/custom/cbe-check", method: "POST", body: { x: 1 } }),
    })
    assert.equal(errCbe.status, 400)
    const errCbeJson = await errCbe.json()
    assert.equal(errCbeJson.code, "ERROR")
    assert.equal(errCbeJson.message, "Feature disabled")
    assert.equal(captured[1].headers["X-2FA-Token"], "cbe_2fa_raw_test")
  } finally {
    globalThis.fetch = origMockFetch
  }

  // 5. Valid Telebirr raw call and root discovery listing
  const okTb = await fetch(`${baseUrl}/api/telebirr/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tbRaw}` },
    body: JSON.stringify({ endpoint: "v1/queryBalance", body: {} }),
  })
  assert.equal(okTb.status, 200)
  const okTbJson = await okTb.json()
  assert.equal(okTbJson.success, true)
  assert.ok(okTbJson.data)

  const rootRes = await fetch(`${baseUrl}/`)
  assert.equal(rootRes.status, 200)
  const rootJson = await rootRes.json()
  assert.ok(rootJson.endpoints.cbe.some((line) => line.includes("/api/cbe/raw")))
})
