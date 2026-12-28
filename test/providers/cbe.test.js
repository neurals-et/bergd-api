import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { CbeClient } from "../../src/providers/cbe/client.js"
import {
  DEFAULT_CBE_APP_ID,
  DEFAULT_CBE_APP_VERSION,
  CBE_TWO_FACTOR_HEADERS,
} from "../../src/providers/cbe/crypto.js"
import {
  isCbeAccount,
  extractCbeAccounts,
  normalizeCbeAccount,
  normalizeCbeLookup,
  extractCbeReceiptToken,
  normalizeCbeReceipt,
} from "../../src/providers/cbe/helpers.js"
import { clearConfigCache, loadConfig } from "../../src/core/config.js"

let tmpConfigPath

test.before(() => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-cbe-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  // Explicit nulls stop the loader from merging the developer's real
  // ~/.config/cbe/config.json credentials into the test process.
  fs.writeFileSync(
    tmpConfigPath,
    JSON.stringify({
      providers: {
        telebirr: {},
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
          deviceId: null,
          accountNumber: null,
        },
      },
    }),
  )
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

function interceptFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts = {}) => {
    const call = {
      url: String(url),
      method: opts.method || "GET",
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    }
    calls.push(call)
    return handler(call)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

const json = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })

test("cbe helpers: isCbeAccount validates 13-digit standard accounts", () => {
  assert.equal(isCbeAccount("1000123456789"), true)
  assert.equal(isCbeAccount("1000987654321"), true)
  assert.equal(isCbeAccount("2000123456789"), false)
  assert.equal(isCbeAccount("100012345678"), false)
  assert.equal(isCbeAccount("10001234567890"), false)
  assert.equal(isCbeAccount("0911223344"), false)
  assert.equal(isCbeAccount(""), false)
})

test("cbe helpers: extractCbeAccounts and normalizeCbeAccount handle real gateway shapes", () => {
  const fromArray = [{ accountNumber: "1000555666777", workingBalance: "1,250.75", currency: "ETB" }]
  assert.equal(extractCbeAccounts(fromArray).length, 1)
  assert.deepEqual(normalizeCbeAccount(fromArray[0]), {
    provider: "cbe",
    accountId: "1000555666777",
    accountType: "SAVING",
    accountName: "CBE Account",
    balance: 1250.75,
    available: 1250.75,
    currency: "ETB",
    status: "ACTIVE",
  })

  const fromData = { status: "SUCCESS", data: [{ account_number: "1000123456789", available_balance: "400.00", current_balance: "500.00" }] }
  const normalizedData = normalizeCbeAccount(extractCbeAccounts(fromData)[0])
  assert.equal(normalizedData.accountId, "1000123456789")
  assert.equal(normalizedData.balance, 500)
  assert.equal(normalizedData.available, 400)

  const fromNested = { status: "SUCCESS", data: { accounts: [{ accountNo: "1000999999999", balance: 99.5 }] } }
  assert.equal(normalizeCbeAccount(extractCbeAccounts(fromNested)[0]).accountId, "1000999999999")
  assert.equal(normalizeCbeAccount(extractCbeAccounts(fromNested)[0]).available, 99.5)

  const fromSingle = { status: "SUCCESS", data: { accountNumber: "1000888888888", amount: "2500" } }
  assert.equal(normalizeCbeAccount(extractCbeAccounts(fromSingle)[0]).balance, 2500)
})

test("cbe helpers: normalizeCbeLookup handles live CBE account info payloads", () => {
  const live = {
    accountNumber: "1000987654321",
    accountHolder: "Test Holder",
    currencyCode: "ETB",
    accountCategory: {
      categoryCode: "6540",
      shortName: "Women Saving Ac",
      description: "Women Saving Account",
      canTransfer: true,
    },
  }
  assert.deepEqual(normalizeCbeLookup(live), {
    holderName: "Test Holder",
    category: "Women Saving Account",
    currency: "ETB",
    active: true,
  })
})

test("cbe helpers: extractCbeReceiptToken and normalizeCbeReceipt handle live ReceiptResult payloads", () => {
  assert.equal(extractCbeReceiptToken("v2-hfHCxTestToken1234"), "v2-hfHCxTestToken1234")
  assert.equal(extractCbeReceiptToken("https://mbreciept.cbe.com.et/v2-hfHCxTestToken1234."), "v2-hfHCxTestToken1234")

  const liveReceipt = {
    id: "FT2635512345",
    businessStatus: "COMPLETED",
    status: "SUCCESS",
    debitAccountHolder: "Abebe Kebede",
    debitAccountNo: "1*********111",
    creditAccountHolder: "Tigist Haile",
    creditAccountNo: "1*********387",
    amountCredited: "500.00 ETB",
    creditCurrency: "ETB",
    serviceChargeValue: "1.50",
    vatValue: "0.23",
    processingDate: "2026-12-21T20:10:00Z",
  }
  assert.deepEqual(normalizeCbeReceipt(liveReceipt, "v2-hfHCxTestToken1234"), {
    txnId: "FT2635512345",
    reference: "FT2635512345",
    amount: "500.00",
    payer: "Abebe Kebede 1*********111",
    payee: "Tigist Haile 1*********387",
    fee: "1.73",
    timestamp: "2026-12-21T20:10:00Z",
    currency: "ETB",
    found: true,
    failed: false,
  })
})

test("cbe client: builds the real app identity, device and 2FA headers", () => {
  const client = new CbeClient({
    token: "test_jwt_bearer",
    twoFactorToken: "device_token_99",
    handshakeId: "hs_test_12345",
    deviceId: "cbe_dev_test",
    deviceModel: "Pixel 8 Pro",
  })

  const headers = client.headers()
  assert.equal(headers["X-App-ID"], DEFAULT_CBE_APP_ID)
  assert.equal(headers["X-App-ID"], "d1292e42-7400-49de-a2d3-9731caa4c819")
  assert.equal(headers["X-App-Version"], DEFAULT_CBE_APP_VERSION)
  assert.equal(headers["X-App-Version"], "0a01980b-9859-1369-8198-59f403820000")
  assert.equal(headers["X-App-Platform"], "android")
  assert.equal(headers["X-App-Device"], "Pixel 8 Pro")
  assert.equal(headers["X-App-Device-Id"], "cbe_dev_test")
  assert.equal(headers["Authorization"], "Bearer test_jwt_bearer")
  assert.equal(headers["X-Handshake-ID"], "hs_test_12345")
  assert.equal(headers["Content-Type"], "application/json")
  for (const name of CBE_TWO_FACTOR_HEADERS) {
    assert.equal(headers[name], "device_token_99", `${name} carries the device token`)
  }

  const authHeaders = client.headers(false)
  for (const name of CBE_TWO_FACTOR_HEADERS) {
    assert.equal(authHeaders[name], undefined, `${name} omitted on auth/2FA calls`)
  }
})

test("cbe client: PIN → OTP → passphrase lifecycle keeps the interim bearer separate", async () => {
  const interim = "eyJhbGciOiJ.eyJzdWIiOiJ.sig.part.extra"
  const mock = interceptFetch((call) => {
    if (call.url.includes("sign-in/pin")) {
      return json({
        status: "SUCCESS",
        accessToken: interim,
        accessTokenExpiresIn: 1200,
        refreshToken: "refresh_pin_1",
        refreshTokenExpiresIn: 1800,
        tfaRequired: true,
        user: { phone: "251911000000", fullName: "Abebe Kebede", customerId: "CBE9941028" },
      })
    }
    if (call.url.includes("request-token")) {
      return json({ status: "SUCCESS", verificationId: "vid_9988", expiryTime: 300, passphraseConfigured: true })
    }
    if (call.url.includes("two-factor/validate")) {
      return json({
        status: "SUCCESS",
        token: "device_token_abc",
        validTo: "2027-04-25T00:00:00.000Z",
        verifyTokenWithPassphrase: true,
      })
    }
    if (call.url.includes("verify-token-with-passphrase")) {
      return json({ status: "SUCCESS", accessToken: "session.jwt.token", expiresIn: 1800 })
    }
    return json({ status: "SUCCESS" })
  })

  try {
    const client = new CbeClient({ apiBase: "https://test.cbe.local/api", deviceId: "cbe_dev_flow" })

    const login = await client.signInPin("251911000000", "1234")
    assert.equal(login.accessToken, interim)
    assert.equal(login.tfaRequired, true)
    assert.equal(client.token, interim)
    assert.equal(client.hasInterimToken(), true)
    assert.equal(client.getRefreshToken(), "refresh_pin_1")
    assert.equal(client.refreshTokenExpiresIn, 1800)
    assert.equal(client.tokenExpiresIn, 1200)

    const otpReq = await client.requestOtp("251911000000")
    assert.equal(otpReq.verificationId, "vid_9988")
    assert.equal(otpReq.passphraseConfigured, true)
    const requestCall = mock.calls.find((c) => c.url.includes("request-token"))
    assert.ok(requestCall.url.includes("deliveryMethod=SMS"))
    assert.ok(requestCall.url.includes("phone=251911000000"))
    assert.equal(requestCall.body, null, "request-token carries query params, not a JSON body")
    assert.equal(requestCall.headers.Authorization, `Bearer ${interim}`)
    for (const name of CBE_TWO_FACTOR_HEADERS) {
      assert.equal(requestCall.headers[name], undefined)
    }

    const otpVerify = await client.verifyOtp("vid_9988", "123456")
    assert.equal(otpVerify.deviceToken, "device_token_abc")
    assert.equal(otpVerify.passphraseRequired, true)
    // The device token is a 2FA credential, never the data-session bearer.
    assert.equal(client.token, interim)
    assert.equal(client.hasInterimToken(), true)
    assert.equal(client.getTwoFactorToken(), "device_token_abc")
    const validateCall = mock.calls.find((c) => c.url.includes("two-factor/validate"))
    assert.deepEqual(validateCall.body, { verificationId: "vid_9988", otp: "123456" })
    assert.equal(validateCall.headers.Authorization, `Bearer ${interim}`)
    for (const name of CBE_TWO_FACTOR_HEADERS) {
      assert.equal(validateCall.headers[name], undefined)
    }

    const pass = await client.verifyPassphrase("device_token_abc", " secret ")
    assert.equal(pass.sessionToken, "session.jwt.token")
    const passCall = mock.calls.find((c) => c.url.includes("verify-token-with-passphrase"))
    assert.deepEqual(passCall.body, {
      token: "device_token_abc",
      tfaToken: "device_token_abc",
      passphrase: " secret ",
    })
    assert.equal(passCall.headers.Authorization, `Bearer ${interim}`)
    assert.equal(passCall.headers["X-2FA-Token"], undefined)

    // A distinct session JWT replaces the interim bearer.
    client.setToken(pass.sessionToken, 1800)
    assert.equal(client.token, "session.jwt.token")
    assert.equal(client.hasInterimToken(), false)
  } finally {
    mock.restore()
  }
})

test("cbe client: persisted promotion stores the interim issue time and keeps device trust on logout", () => {
  const client = new CbeClient({
    persist: true,
    phone: "251911000000",
    deviceId: "cbe_dev_persist",
  })
  client.setInterimToken("interim.jwe.token.aa.bb", 1200)
  assert.equal(loadConfig().providers.cbe.accessToken, null, "interim is never persisted as a session")

  client.setTwoFactorToken("device_token_persist", "2027-04-25T00:00:00.000Z")
  client.setRefreshToken("refresh_persist", 1800)
  const interimIssuedAt = client.tokenIssuedAt
  client.promoteInterimToken()

  let cfg = loadConfig().providers.cbe
  assert.equal(cfg.accessToken, "interim.jwe.token.aa.bb")
  assert.equal(cfg.tokenIssuedAt, interimIssuedAt)
  assert.equal(cfg.tokenExpiresIn, 1200)
  assert.equal(cfg.twoFactorToken, "device_token_persist")
  assert.equal(cfg.refreshToken, "refresh_persist")
  assert.equal(cfg.refreshTokenExpiresIn, 1800)
  assert.equal(cfg.phone, "251911000000")

  client.clearSession()
  cfg = loadConfig().providers.cbe
  assert.equal(cfg.accessToken, null)
  assert.equal(cfg.refreshToken, null)
  assert.equal(cfg.twoFactorToken, "device_token_persist", "logout keeps the 6-month device token")

  client.clearSession({ forgetDevice: true })
  cfg = loadConfig().providers.cbe
  assert.equal(cfg.twoFactorToken, null)
})

test("cbe client: trusted-device probe replays the interim bearer plus X-2FA-Token", async () => {
  const mock = interceptFetch((call) => {
    if (call.url.includes("accounts/mine")) {
      return json({ status: "SUCCESS", accounts: [{ accountNumber: "1000123456789" }] })
    }
    return json({ status: "SUCCESS" })
  })
  try {
    const client = new CbeClient({ apiBase: "https://test.cbe.local/api", deviceId: "cbe_dev_probe" })
    assert.equal(await client.probeTrustedDevice(), false, "no device token means no probe")

    client.setInterimToken("interim.jwt.token", 1200)
    client.setTwoFactorToken("device_token_probe")
    assert.equal(await client.probeTrustedDevice(), true)
    const probeCall = mock.calls.find((c) => c.url.includes("accounts/mine"))
    assert.equal(probeCall.headers.Authorization, "Bearer interim.jwt.token")
    assert.equal(probeCall.headers["X-2FA-Token"], "device_token_probe")

    mock.restore()
    const rejected = interceptFetch(() => json({ message: "TFA_INVALID_TOKEN" }, 401))
    try {
      assert.equal(await client.probeTrustedDevice(), false)
    } finally {
      rejected.restore()
    }
  } finally {
    mock.restore()
  }
})

test("cbe client: refresh swaps both bearer and refresh token, clears a rejected refresh", async () => {
  const mock = interceptFetch((call) => {
    if (call.url.includes("refresh-token")) {
      return json({
        status: "SUCCESS",
        accessToken: "refreshed_session.jwt.token",
        accessTokenExpiresIn: 1800,
        refreshToken: "refresh_2",
        refreshTokenExpiresIn: 1800,
      })
    }
    return json({ status: "SUCCESS" })
  })
  try {
    const client = new CbeClient({
      apiBase: "https://test.cbe.local/api",
      token: "old_session.jwt.token",
      tokenExpiresIn: 1200,
      refreshToken: "refresh_1",
    })
    const result = await client.refreshSession()
    assert.equal(result.refreshed, true)
    assert.equal(client.token, "refreshed_session.jwt.token")
    assert.equal(client.tokenExpiresIn, 1800)
    assert.equal(client.refreshToken, "refresh_2")
    const refreshCall = mock.calls.find((c) => c.url.includes("refresh-token"))
    assert.deepEqual(refreshCall.body, { refreshToken: "refresh_1" })
    assert.equal(refreshCall.headers["X-2FA-Token"], undefined)
  } finally {
    mock.restore()
  }

  const expired = interceptFetch(() => json({ message: "refresh token expired" }, 401))
  try {
    const client = new CbeClient({
      apiBase: "https://test.cbe.local/api",
      token: "old_session",
      refreshToken: "refresh_expired",
    })
    const result = await client.refreshSession()
    assert.equal(result.refreshed, false)
    assert.equal(client.refreshToken, null, "rejected refresh token is dropped")
  } finally {
    expired.restore()
  }
})

test("cbe client: account lookups and transfers", async () => {
  const mock = interceptFetch((call) => {
    if (call.url.includes("accounts/info")) {
      return json({ status: "SUCCESS", accountHolderName: "Tigist Haile" })
    }
    if (call.url.includes("external-bank/account-info")) {
      return json({ status: "SUCCESS", accountHolderName: "External Recipient" })
    }
    if (call.url.includes("internal-a2a")) {
      return json({ status: "SUCCESS", transactionId: "FT12345678" })
    }
    if (call.url.includes("external-bank")) {
      return json({ status: "SUCCESS", transactionId: "ET87654321" })
    }
    return json({ status: "SUCCESS" })
  })
  try {
    const client = new CbeClient({ apiBase: "https://test.cbe.local/api" })
    const lookup = await client.lookupAccountInfo("1000987654321")
    assert.equal(lookup.accountHolderName, "Tigist Haile")

    const extLookup = await client.lookupExternalAccount("AWASH", "0132049102")
    assert.equal(extLookup.accountHolderName, "External Recipient")

    const tx = await client.transferInternal("1000123456789", "1000987654321", 500, "Dinner", "Tigist Haile")
    assert.equal(tx.transactionId, "FT12345678")
    const internalCall = mock.calls.find((c) => c.url.includes("internal-a2a"))
    // Exact TransferRequest.toJson() contract from libapp.so v6.1.2.
    assert.deepEqual(internalCall.body, {
      sourceAccountNumber: "1000123456789",
      destinationAccount: "1000987654321",
      remarks: "Dinner",
      amount: 500,
      additionalData: null,
    })

    const extTx = await client.transferExternal("1000123456789", "AWASH", "0132049102", 1000, "Rent", "External Recipient")
    assert.equal(extTx.transactionId, "ET87654321")
    const externalCall = mock.calls.find((c) => c.url.endsWith("external-bank"))
    // Exact OtherBank.toJson() request fields from libapp.so v6.1.2.
    assert.deepEqual(externalCall.body, {
      sourceAccountNumber: "1000123456789",
      destinationBankCode: "AWASH",
      destinationAccount: "0132049102",
      remarks: "Rent",
      amount: 1000,
    })

    const rcptClient = new CbeClient({
      apiBase: "https://test.cbe.local/api",
      token: "session_jwt_should_not_be_sent",
      twoFactorToken: "device_token_should_not_be_sent",
    })
    await rcptClient.getTransactionReceipt("https://mbreciept.cbe.com.et/v2-hfHCxTest")
    const rcptCall = mock.calls.find((c) => c.url.includes("public/transaction-detail/"))
    assert.ok(rcptCall.url.endsWith("/v1/transactions/public/transaction-detail/v2-hfHCxTest"))
    assert.equal(rcptCall.headers.Authorization, undefined)
    assert.equal(rcptCall.headers["X-2FA-Token"], undefined)
  } finally {
    mock.restore()
  }
})

test("cbe client: error contracts for non-JSON, 5xx upstream and rejected auth", async () => {
  const client = new CbeClient({ apiBase: "https://test.cbe.local/api" })

  const nonJson = interceptFetch(() =>
    new Response("<html>Gateway Down</html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    }),
  )
  try {
    await assert.rejects(async () => client.lookupAccountInfo("1000987654321"), {
      code: "UPSTREAM_NON_JSON",
      status: 502,
    })
  } finally {
    nonJson.restore()
  }

  const upstream500 = interceptFetch(() =>
    json({ status: "FAIL", message: "Core Banking Unavailable" }, 500),
  )
  try {
    await assert.rejects(async () => client.lookupAccountInfo("1000987654321"), {
      code: "UPSTREAM_HTTP_ERROR",
      status: 502,
    })
  } finally {
    upstream500.restore()
  }

  const badPin = interceptFetch(() => json({ message: "Invalid credentials" }, 401))
  try {
    await assert.rejects(async () => client.signInPin("251911000000", "0000"), {
      code: "CBE_AUTH_FAILED",
      status: 401,
    })
  } finally {
    badPin.restore()
  }
})

test("cbe client: raw() validates endpoint/method and forwards query, body, and twoFactor options", async () => {
  const mock = interceptFetch((call) => {
    if (call.url.includes("v1/custom/action")) {
      return json({ status: "SUCCESS", echoed: call.body })
    }
    return json({ status: "SUCCESS", items: [1, 2] })
  })
  try {
    const client = new CbeClient({
      apiBase: "https://test.cbe.local/api",
      token: "cbe_jwt",
      twoFactorToken: "cbe_2fa_tok",
    })

    const getRes = await client.raw("/v1/accounts", {
      query: { page: 2, empty: "", skip: null },
    })
    assert.deepEqual(getRes.items, [1, 2])
    assert.equal(mock.calls[0].method, "GET")
    assert.equal(mock.calls[0].url, "https://test.cbe.local/api/v1/accounts?page=2")
    assert.equal(mock.calls[0].body, null)
    assert.equal(mock.calls[0].headers["X-2FA-Token"], "cbe_2fa_tok")

    const postRes = await client.raw("v1/custom/action", {
      method: "post",
      body: { amount: 25 },
      twoFactor: false,
    })
    assert.deepEqual(postRes.echoed, { amount: 25 })
    assert.equal(mock.calls[1].method, "POST")
    assert.equal(mock.calls[1].headers["X-2FA-Token"], undefined)

    for (const badEndpoint of ["", "v2/accounts", "https://evil.com/v1/x", "v1/../secret", "v1\\win", `v1/${"a".repeat(180)}`]) {
      await assert.rejects(() => client.raw(badEndpoint), {
        code: "BAD_ENDPOINT",
        status: 400,
      })
    }

    await assert.rejects(() => client.raw("v1/accounts", { method: "TRACE" }), {
      code: "BAD_METHOD",
      status: 400,
    })
    assert.equal(mock.calls.length, 2)
  } finally {
    mock.restore()
  }
})
