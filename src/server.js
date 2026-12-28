/**
 * Bergd API: Universal Banking & Mobile Money HTTP Server
 *
 * Zero-dependency REST layer over Telebirr and Commercial Bank of Ethiopia (CBE).
 * Supports unified multi-provider routing and provider-specific namespaces.
 */

import http from "node:http"

import { loadConfig, saveConfig } from "./core/config.js"
import { walletSecretKey, findCallerTokenRecord } from "./core/vault.js"
import { formatAmount, maskPhone, extractCallerToken, APP_VERSION } from "./core/utils.js"
import { facade } from "./core/facade.js"
import { log } from "./core/log.js"

import { api, isSuccessCode, GATEWAY_TIMEOUT_MS } from "./providers/telebirr/client.js"
import { TELEBIRR_ROUTES, resolveWalletPin, tryAutoPersistPin } from "./providers/telebirr/routes.js"
import { CBE_ROUTES } from "./providers/cbe/routes.js"
import { isCbeAccount, normalizeCbeLookup } from "./providers/cbe/helpers.js"

const SERVER_VERSION = APP_VERSION
const SERVER_NAME = `bergd-api/${SERVER_VERSION}`
const MAX_BODY = 1024 * 1024 // 1 MB

// Deployment settings

function intFrom(env) {
  const n = parseInt(env || "", 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

const DEPLOY_CFG = loadConfig()
const settings = {
  corsOrigins: (
    process.env.BERGD_CORS_ORIGINS || process.env.TELEBIRR_CORS_ORIGINS
      ? (process.env.BERGD_CORS_ORIGINS || process.env.TELEBIRR_CORS_ORIGINS).split(",")
      : Array.isArray(DEPLOY_CFG.corsOrigins) ? DEPLOY_CFG.corsOrigins : []
  ).map((s) => String(s).trim()).filter(Boolean),
  rateLimitPerMinute:
    intFrom(process.env.RATE_LIMIT_PER_MINUTE) ??
    (Number.isInteger(DEPLOY_CFG.rateLimitPerMinute) ? DEPLOY_CFG.rateLimitPerMinute : 0),
  trustProxy:
    (process.env.BERGD_TRUST_PROXY || process.env.TELEBIRR_TRUST_PROXY || DEPLOY_CFG.trustProxy || "").toString() === "1" ||
    (process.env.BERGD_TRUST_PROXY || process.env.TELEBIRR_TRUST_PROXY || "").toLowerCase() === "true",
}
let startedAt = Date.now()

// Response envelope

const CORS_METHODS = "GET, POST, DELETE, OPTIONS"
const CORS_HEADERS = "Content-Type, Authorization, X-Provider, X-Caller-Token, X-Account, X-Provider-Account"

function corsHeader(res, extraHeaders = {}) {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Methods": CORS_METHODS,
    "Access-Control-Allow-Headers": CORS_HEADERS,
    "Cache-Control": "no-store",
    ...extraHeaders,
    ...(res?.__corsOrigin ? { "Access-Control-Allow-Origin": res.__corsOrigin } : {}),
  }
}

function sendJson(res, status, payload) {
  if (!res || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, { ...corsHeader(res), "Content-Length": Buffer.byteLength(body) })
  res.end(body)
}

function ok(res, { code = "OK", message = "ok", data = {}, upstream = null, token = null } = {}, status = 200) {
  sendJson(res, status, {
    success: true,
    status,
    code,
    message,
    ...(token ? { token } : {}),
    ...(data != null ? { data } : {}),
    ...(upstream ? { upstream } : {}),
  })
}

function bizError(res, resp, fallbackMessage = "upstream rejected the request", status = 400) {
  fail(res, status, String(resp?.responseCode || resp?.status || "UPSTREAM_ERROR"), resp?.responseDesc || resp?.responseMessage || resp?.message || fallbackMessage, {
    upstream: resp ?? undefined,
  })
}

function fail(res, status, code, message, extra = {}) {
  sendJson(res, status, { success: false, status, code, message, ...extra })
}

// Rate Limiting

const rateBuckets = new Map()
function rateLimitCheck(bucket, perMinute) {
  if (!perMinute || perMinute <= 0) return null
  const now = Date.now()
  const window = 60_000
  let b = rateBuckets.get(bucket)
  if (!b || now - b.windowStart >= window) {
    if (rateBuckets.size > 20_000) {
      for (const [k, v] of rateBuckets) if (now - v.windowStart >= window) rateBuckets.delete(k)
    }
    rateBuckets.set(bucket, { windowStart: now, count: 1 })
    return null
  }
  b.count += 1
  return b.count > perMinute ? Math.ceil((b.windowStart + window - now) / 1000) : null
}

// Caller tokens & Auth

function getTokenRecords() {
  const cfg = loadConfig()
  return Array.isArray(cfg.callerTokens) ? cfg.callerTokens : []
}

const callerUsageBuffer = new Map()
function recordCallerTokenUse(tokenRecord) {
  callerUsageBuffer.set(tokenRecord.id, Date.now())
}

function flushCallerUsage() {
  if (!callerUsageBuffer.size) return
  const records = getTokenRecords()
  let changed = false
  for (const r of records) {
    const ts = callerUsageBuffer.get(r.id)
    if (ts && ts !== r.lastUsedAt) {
      r.lastUsedAt = ts
      changed = true
    }
  }
  callerUsageBuffer.clear()
  if (changed) saveConfig({ callerTokens: records })
}

function resolveActor(req, res, { allowAnonymousSignup = false } = {}) {
  const candidate = extractCallerToken(req)
  if (!candidate) {
    if (allowAnonymousSignup) {
      return { type: "signup", token: null, rawToken: null }
    }
    fail(res, 401, "AUTH_REQUIRED", "Authentication required: provide Authorization: Bearer bgd_... or X-Caller-Token")
    return null
  }

  const source = req.headers["x-caller-token"] ? "x-caller-token" : "bearer"
  if (!(candidate.startsWith("tbr_") || candidate.startsWith("bgd_") || source === "x-caller-token")) {
    fail(res, 401, "UNAUTHORIZED", "Invalid caller token")
    return null
  }

  const found = findCallerTokenRecord(candidate, getTokenRecords())
  if (!found) {
    fail(res, 401, "CALLER_TOKEN_INVALID", "Provided caller token does not match any registered token")
    return null
  }
  if (found.revokedAt) {
    fail(res, 401, "CALLER_TOKEN_REVOKED", `Caller token '${found.name || found.id}' was revoked`)
    return null
  }
  if (found.expiresAt && Date.now() > found.expiresAt) {
    fail(res, 401, "CALLER_TOKEN_EXPIRED", `Caller token '${found.name || found.id}' has expired`)
    return null
  }
  recordCallerTokenUse(found)
  return { type: "caller", token: found, rawToken: candidate }
}

function readBody(req, res) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on("data", (c) => {
      size += c.length
      if (size > MAX_BODY) {
        fail(res, 413, "BODY_TOO_LARGE", `Body exceeds ${MAX_BODY} bytes`)
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on("end", () => {
      if (chunks.length === 0) return resolve({})
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}")
        resolve(parsed && typeof parsed === "object" ? parsed : {})
      } catch {
        fail(res, 400, "BAD_JSON", "Request body must be valid JSON")
        resolve(null)
      }
    })
    req.on("error", () => resolve(null))
  })
}

function catchUpstream(res, e, contextLabel = "request") {
  if (!res || res.writableEnded) return
  if (e && (e.name === "TimeoutError" || e.name === "AbortError" || e.code === "UND_ERR_ABORTED")) {
    const detail = e.upstreamEndpoint ? ` (${e.upstreamEndpoint}, ${e.timeoutMs || GATEWAY_TIMEOUT_MS}ms)` : ""
    log.error(`${contextLabel}: gateway timeout${detail}`)
    fail(res, 504, "UPSTREAM_TIMEOUT", "Gateway did not respond in time. For transfers, check /api/history before retrying.")
  } else if (e?.code === "UPSTREAM_HTTP_ERROR" || e?.code === "UPSTREAM_NON_JSON") {
    log.error(`${contextLabel}: ${e.message}`)
    fail(res, e.status || 502, e.code || "UPSTREAM_ERROR", e.message, { upstream: e.upstream ?? undefined })
  } else if (Number.isInteger(e?.status) && e.status >= 400 && e.status < 500) {
    // Upstream auth/validation rejection (bad PIN, locked account, expired
    // session, …): surface the real status instead of flattening it to a 500.
    log.warn(`${contextLabel}: ${e.message}`)
    fail(res, e.status, e.code || "UPSTREAM_REQUEST_REJECTED", e.message)
  } else if (e?.code === "INVALID_AMOUNT") {
    fail(res, 400, "INVALID_AMOUNT", e.message)
  } else {
    log.error(`${contextLabel}:`, e?.stack || e)
    fail(res, 500, "INTERNAL_ERROR", e?.message || `Unexpected error during ${contextLabel}`)
  }
}

// Unified Banking Handlers

async function handleBalance(ctx) {
  const { req, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
  })
  const account = facade.resolveAccount({
    header: req?.headers?.["x-account"] || req?.headers?.["x-provider-account"],
    query: query?.get("account"),
  })
  const p = tokenProvider || query?.get("provider") || req?.headers?.["x-provider"] || provider
  const result = await facade.getBalance({ provider: p, account, callerToken, rawToken: ctx.rawToken })
  return ctx.ok({
    code: "OK",
    message: "Balance retrieved",
    data: result,
  })
}

async function handleQuote(ctx) {
  const { req, body, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
    body,
  })
  const account = facade.resolveAccount({
    header: req?.headers?.["x-account"] || req?.headers?.["x-provider-account"],
    query: query?.get("account"),
    body,
  })

  const destination = body.to || body.toAccount || body.receiver
  if (!destination) return ctx.fail(400, "INVALID_ACCOUNT", "body.to is required")
  let amount = null
  if (body.amount) {
    try { amount = formatAmount(body.amount) } catch (e) { return ctx.fail(400, "INVALID_AMOUNT", e.message) }
  }

  const pin = body.pin || null
  if (pin) {
    tryAutoPersistPin(pin, callerToken, ctx.rawToken)
  }

  const q = await facade.quoteRecipient({
    to: destination,
    amount,
    bankCode: body.bankCode || body.bank,
    provider,
    account,
    callerToken,
    rawToken: ctx.rawToken,
    pin,
  })
  return ctx.ok({
    code: "OK",
    message: "Recipient verified",
    data: q,
  })
}

async function handleSendMoney(ctx) {
  const { req, body, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
    body,
  })
  const account = facade.resolveAccount({
    header: req?.headers?.["x-account"] || req?.headers?.["x-provider-account"],
    query: query?.get("account"),
    body,
  })

  const destination = body.to || body.toAccount || body.receiver
  if (!destination) return ctx.fail(400, "INVALID_ACCOUNT", "body.to (or toAccount) is required")
  let amount
  try { amount = formatAmount(body.amount) } catch (e) { return ctx.fail(400, "INVALID_AMOUNT", e.message) }

  let pin = null
  if (provider === "telebirr") {
    pin = resolveWalletPin(ctx)
    if (!pin) return
  }

  const tx = await facade.sendMoney({
    from: body.from || body.fromAccount || account,
    to: destination,
    amount,
    pin,
    bankCode: body.bankCode || body.bank,
    note: body.note || body.reason || body.remarks || "",
    holderName: String(body.holderName || "").trim(),
    prepayId: body.prepayId || null,
    provider,
    account,
    callerToken,
    rawToken: ctx.rawToken,
  })

  return ctx.ok({
    code: "OK",
    message: "Transfer completed",
    data: tx,
  })
}

async function handleBankSend(ctx) {
  const { req, body, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
    body,
  })
  const account = facade.resolveAccount({
    header: req?.headers?.["x-account"] || req?.headers?.["x-provider-account"],
    query: query?.get("account"),
    body,
  })

  const bankCode = String(body.bankCode ?? body.bankShortCode ?? body.bank ?? "").trim()
  if (!bankCode) return ctx.fail(400, "INVALID_BANK", "body.bankCode is required (see GET /api/banks)")

  const destination = String(body.accountNo ?? body.accountNumber ?? body.toAccount ?? body.to ?? "").trim()
  if (!destination) return ctx.fail(400, "INVALID_ACCOUNT", "body.accountNo is required")

  let amount
  try { amount = formatAmount(body.amount) } catch (e) { return ctx.fail(400, "INVALID_AMOUNT", e.message) }

  let pin = null
  if (provider === "telebirr") {
    pin = resolveWalletPin(ctx)
    if (!pin) return
  }

  const tx = await facade.sendMoney({
    from: body.from || body.fromAccount || account,
    to: destination,
    amount,
    pin,
    bankCode,
    note: body.note || body.reason || body.remarks || "",
    holderName: String(body.holderName || "").trim(),
    prepayId: body.prepayId || null,
    provider,
    account,
    callerToken,
    rawToken: ctx.rawToken,
  })

  return ctx.ok({
    code: "OK",
    message: "Bank transfer completed",
    data: tx,
  })
}

async function handleBanks(ctx) {
  const { req, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || query?.get("provider") || req?.headers?.["x-provider"] || null
  const banks = await facade.getBanks({ provider, callerToken, rawToken: ctx.rawToken })
  return ctx.ok({ code: "OK", message: "Banks retrieved", data: { banks } })
}

async function handleBankVerify(ctx) {
  const { req, body, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
    body,
  })
  const bankCode = String(body.bankCode ?? body.bankShortCode ?? "").trim()
  const accountNo = String(body.accountNo ?? body.accountNumber ?? body.account ?? "").trim()
  if (!accountNo) return ctx.fail(400, "INVALID_ACCOUNT", "body.accountNo is required")

  // Telebirr EthSwitch verification
  if (provider === "telebirr") {
    const effectiveBankCode = bankCode || (isCbeAccount(accountNo) ? "0003" : "")
    if (!effectiveBankCode) return ctx.fail(400, "INVALID_BANK", "body.bankCode is required for Telebirr EthSwitch verification")
    const tbClient = facade.getTelebirrClient(callerToken, ctx.rawToken)
    const shortCode = await tbClient.resolveBankShortCode(effectiveBankCode)
    const holder = await tbClient.getBankHolderName(shortCode || effectiveBankCode, accountNo)
    if (!holder) {
      return ctx.fail(404, "HOLDER_UNKNOWN", "Could not resolve holder name from EthSwitch")
    }
    return ctx.ok({
      code: "OK",
      message: "External bank account verified",
      data: {
        provider: "telebirr",
        bankCode: shortCode || effectiveBankCode,
        accountNo,
        holderName: holder,
        category: "EXTERNAL_BANK",
        active: true,
      },
    })
  }

  // CBE EthSwitch or internal verification
  if (!bankCode && !isCbeAccount(accountNo)) return ctx.fail(400, "INVALID_BANK", "body.bankCode is required")
  const cbeClient = facade.getCbeClient(callerToken)
  if (bankCode && bankCode.toUpperCase() !== "CBE") {
    const info = await cbeClient.lookupExternalAccount(bankCode, accountNo)
    const parsed = normalizeCbeLookup(info)
    return ctx.ok({
      code: "OK",
      message: "External bank account verified",
      data: {
        provider: "cbe",
        bankCode,
        accountNo,
        holderName: parsed.holderName,
        category: "EXTERNAL_BANK",
        active: parsed.active,
      },
    })
  }
  const info = await cbeClient.lookupAccountInfo(accountNo)
  const parsed = normalizeCbeLookup(info)
  return ctx.ok({
    code: "OK",
    message: "CBE account verified",
    data: {
      provider: "cbe",
      accountNo,
      holderName: parsed.holderName,
      category: parsed.category,
      currency: parsed.currency,
      active: parsed.active,
    },
  })
}

async function handleHistory(ctx) {
  const { req, query, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
  })

  if (provider === "cbe") {
    const cbeClient = facade.getCbeClient(callerToken)
    const receipt = await cbeClient.getTransactionReceipt("FT_RECENT")
    return ctx.ok({
      code: "OK",
      message: "CBE transaction history",
      data: {
        provider: "cbe",
        countReturned: 1,
        records: [
          {
            orderId: receipt.transactionId,
            title: "CBE Transfer",
            amount: `${receipt.amount} ETB`,
            currency: "ETB",
            counterparty: receipt.payee,
            timestamp: Date.now(),
            verified: receipt.verified,
          },
        ],
      },
    })
  }

  const tbClient = facade.getTelebirrClient(callerToken, ctx.rawToken)
  const page = Math.max(1, parseInt(query.get("page") || "1", 10) || 1)
  const count = Math.min(50, Math.max(1, parseInt(query.get("count") || "20", 10) || 20))
  const category = query.get("category") || "all"
  const records = await tbClient.queryTransList(page, count, category)
  const filtered = query.get("incomeOnly") === "true" ? records.filter((r) => r.isIncome) : records
  return ctx.ok({
    code: "OK",
    message: `Found ${filtered.length} record(s) on page ${page}`,
    data: { provider: "telebirr", page, count, category, countReturned: filtered.length, records: filtered },
  })
}

async function handleHistoryDetail(ctx) {
  const { callerToken } = ctx
  const id = ctx.params[0]
  if (!id) return ctx.fail(400, "INVALID_ID", "transaction reference is required")
  const tokenProvider = (callerToken?.provider || callerToken?.account?.provider || "").toLowerCase()
  const isTelebirrRef = /^(?:HS|RM|PO)/i.test(id)
  const isCbeRef = /^(?:TXN|FT|ET|CBE|v\d+-)/i.test(id) || /mbreciept\.cbe\.com\.et/i.test(id)
  if (tokenProvider) {
    const targetProvider = isCbeRef ? "cbe" : (isTelebirrRef || tokenProvider === "telebirr" ? "telebirr" : "cbe")
    if (tokenProvider !== targetProvider) {
      return ctx.fail(
        400,
        "PROVIDER_MISMATCH",
        `Caller token is linked to ${tokenProvider.toUpperCase()}, but transaction reference '${id}' belongs to ${targetProvider.toUpperCase()}`,
      )
    }
  }
  if (isCbeRef || tokenProvider === "cbe") {
    const cbeClient = facade.getCbeClient(callerToken)
    const rcpt = await cbeClient.getTransactionReceipt(id)
    return ctx.ok({ code: "OK", message: "Receipt verified", data: rcpt })
  }
  const tbClient = facade.getTelebirrClient(callerToken, ctx.rawToken)
  const raw = await tbClient.queryTransDetails(id)
  const code = raw?.responseCode || raw?.jsonContent?.responseCode
  if (code != null && !isSuccessCode(code)) return ctx.bizError(raw, "Could not load transaction details")
  return ctx.ok({ code: String(code || "OK"), message: raw?.responseDesc || "ok", data: raw })
}

// Multi-Method Receive & Payment Verification

async function handleReceiveMoney(ctx) {
  const { req, body, query, params, callerToken } = ctx
  const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
  const provider = tokenProvider || facade.resolveProvider({
    header: req?.headers?.["x-provider"],
    query: query?.get("provider"),
    body,
  })

  const paramId = params?.[0]
  const txnId = body.txnId || body.reference || body.receiptNumber || body.orderId || query.get("txnId") || paramId || null
  const method = body.method || query.get("method") || (txnId ? "receipt" : "history")
  const from = body.from || body.payer || body.payerName || body.sender || query.get("from") || query.get("payer") || query.get("payerName") || null
  const to = body.to || body.receiver || body.payee || body.destination || body.account || query.get("to") || query.get("receiver") || query.get("payee") || null
  const amount = body.amount || query.get("amount") || null
  const note = body.note || body.reason || ""
  const withinMinutes = parseInt(body.withinMinutes || query.get("withinMinutes") || "60", 10) || 60

  try {
    const result = await facade.receiveMoney({
      method,
      txnId,
      from,
      to,
      receiver: to,
      amount,
      note,
      withinMinutes,
      provider,
      callerToken: ctx.callerToken,
      rawToken: ctx.rawToken,
    })

    let message = "Receive operation completed"
    if (result.verified) {
      message = "Payment verified successfully"
    } else if (result.upstream?.state === "fail" || result.upstream?.responseCode === "60700167" || (result.amount == null && !result.verified)) {
      const upstreamDesc = result.upstream?.responseDesc && result.upstream?.responseDesc !== "Operation success."
        ? result.upstream.responseDesc
        : (result.upstream?.title || "Transaction not found or unverified")
      message = `Receipt verification failed: ${upstreamDesc}`
    } else if (result.amountMatch === false && result.expectedAmount) {
      message = `Payment amount mismatch: expected ${result.expectedAmount} ETB but receipt has ${result.amount || "no amount"}`
    } else if (result.payeeMatch === false && result.expectedPayee) {
      message = `Receiver mismatch: payment was sent to '${result.payee || "another account"}' instead of destination account '${result.expectedPayee}'`
    } else if (result.payerMatch === false && result.expectedPayer) {
      message = `Payer mismatch: expected payment from '${result.expectedPayer}' but receipt is from '${result.payer || "unknown"}'`
    } else if (result.message) {
      message = result.message
    }

    return ctx.ok({
      code: "OK",
      message,
      data: result,
    })
  } catch (err) {
    if (
      err?.name === "TimeoutError" ||
      err?.name === "AbortError" ||
      err?.code === "UND_ERR_ABORTED" ||
      err?.code === "UPSTREAM_HTTP_ERROR" ||
      err?.code === "UPSTREAM_NON_JSON" ||
      (Number.isInteger(err?.status) && err.status >= 400)
    ) {
      throw err
    }
    return ctx.fail(400, "RECEIVE_FAILED", err.message)
  }
}

// Diagnostics & Discovery

function handleHealth(ctx) {
  const cfg = loadConfig()
  const secretSet = Boolean(walletSecretKey())
  const tCfg = cfg.providers?.telebirr || {}
  const cCfg = cfg.providers?.cbe || {}
  const allTokens = Array.isArray(cfg.callerTokens) ? cfg.callerTokens : []
  const activeRecords = allTokens.filter((t) => !t.revokedAt)
  const linkedRecords = activeRecords.filter((t) => {
    const acc = t.account || t.accounts?.[t.provider] || {}
    return Boolean(acc.token || acc.accessToken)
  })
  const unlinkedCount = activeRecords.length - linkedRecords.length
  const revokedCount = allTokens.length - activeRecords.length
  const linkedTb = linkedRecords.filter((t) => (t.provider || t.account?.provider) === "telebirr")
  const linkedCbe = linkedRecords.filter((t) => (t.provider || t.account?.provider) === "cbe")
  const tbPinHeld =
    linkedTb.some((t) => Boolean(t.account?.pinEnc || t.accounts?.telebirr?.pinEnc)) ||
    (Boolean(tCfg.pinEnc || cfg.pinEnc) && secretSet)

  return ctx.ok({
    data: {
      service: SERVER_NAME,
      version: SERVER_VERSION,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      providers: {
        telebirr: {
          authenticated: linkedTb.length > 0 || api.hasSession(),
          linkedAccounts: linkedTb.length,
          walletPinHeld: tbPinHeld,
          ...(linkedTb.length === 0 && (api.getPhone() || tCfg.phone || cfg.phone)
            ? { phone: maskPhone(api.getPhone() || tCfg.phone || cfg.phone || null) }
            : {}),
        },
        cbe: {
          authenticated: linkedCbe.length > 0 || Boolean(facade.cbe.token),
          linkedAccounts: linkedCbe.length,
          apiBase: facade.cbe.apiBase,
          ...(linkedCbe.length === 0 && (facade.cbe.accountNumber || cCfg.accountNumber)
            ? { accountNumber: facade.cbe.accountNumber || cCfg.accountNumber || null }
            : {}),
        },
      },
      deployment: {
        authRequired: true,
        callerTokens: activeRecords.length,
        linkedTokens: linkedRecords.length,
        unlinkedTokens: unlinkedCount,
        revokedTokens: revokedCount,
        walletSecretConfigured: secretSet,
        rateLimitPerMinute: settings.rateLimitPerMinute > 0 ? settings.rateLimitPerMinute : null,
        corsOrigins: settings.corsOrigins.length === 0 ? ["*"] : settings.corsOrigins,
        gatewayTimeoutMs: GATEWAY_TIMEOUT_MS,
      },
    },
  })
}

const ENDPOINT_CATALOG = {
  unified: [
    "GET    /health                              Multi-provider health status",
    "GET    /api/balance                         Balance for the token's bound account",
    "POST   /api/money/quote     { to, amount? } Recipient quote with smart routing",
    "POST   /api/money/send      { to, amount }  Universal send money",
    "POST   /api/money/bank/send { bankCode, accountNo, amount } Interbank transfer via EthSwitch",
    "POST   /api/money/receive   { method, ... } Multi-method receive & verification (receipt, history)",
    "POST   /api/money/verify    { txnId, amount? } Verify transaction receipt",
    "GET    /api/banks                           Directory of Ethiopian banks",
    "POST   /api/banks/verify    { bankCode, accountNo } Account name verification",
    "GET    /api/history                         Universal activity history",
    "GET    /api/history/:id                     Transaction receipt verification",
  ],
  telebirr: [
    "GET    /api/telebirr/session                Session status",
    "POST   /api/telebirr/session/pin            PIN login",
    "POST   /api/telebirr/session/otp/request    Request SMS OTP",
    "POST   /api/telebirr/session/otp/verify     Validate SMS OTP",
    "POST   /api/telebirr/session/renew          Renew Telebirr session",
    "POST   /api/telebirr/session/logout         Logout Telebirr session",
    "POST   /api/telebirr/raw                    Raw AppCube gateway pass-through",
  ],
  cbe: [
    "GET    /api/cbe/session                     Session status",
    "POST   /api/cbe/session/pin                 PIN login",
    "POST   /api/cbe/session/otp/request         Request 2FA OTP",
    "POST   /api/cbe/session/otp/verify          Validate 2FA OTP",
    "POST   /api/cbe/session/passphrase          Verify required account passphrase",
    "POST   /api/cbe/session/refresh             Refresh session bearer",
    "POST   /api/cbe/session/device/probe        Check trusted device token",
    "POST   /api/cbe/session/logout              Logout CBE session",
    "GET    /api/cbe/accounts                    List accounts & balances",
    "GET    /api/cbe/accounts/lookup/:acc        Account holder name lookup",
    "POST   /api/cbe/transfers/internal          A2A internal transfer",
    "POST   /api/cbe/transfers/external          EthSwitch interbank transfer",
    "GET    /api/cbe/receipt/:id                 Public transaction receipt verification",
    "POST   /api/cbe/raw                         Raw CBE mobile gateway pass-through",
  ],
}

// Routing Table

const ROUTES = [
  // Root discovery & health
  { method: "GET",    pattern: /^\/$/,                                         auth: "none",    handler: (ctx) =>
      sendJson(ctx.res, 200, { service: SERVER_NAME, version: SERVER_VERSION, endpoints: ENDPOINT_CATALOG }) },
  { method: "GET",    pattern: /^\/health$/,                                   auth: "none",    handler: handleHealth },

  // Unified banking endpoints
  { method: "GET",    pattern: /^\/api\/balance$/,                             auth: "session", scope: "read",    handler: handleBalance },
  { method: "POST",   pattern: /^\/api\/(?:money\/)?quote$/,                   auth: "session", scope: "send",    handler: handleQuote },
  { method: "POST",   pattern: /^\/api\/(?:money\/)?(?:send|transfer)$/,       auth: "session", scope: "send",    handler: handleSendMoney },
  { method: "POST",   pattern: /^\/api\/money\/bank\/send$/,                   auth: "session", scope: "bank",    handler: handleBankSend },
  { method: "POST",   pattern: /^\/api\/(?:money\/)?receive$/,                 auth: "session", scope: "receive", handler: handleReceiveMoney },
  { method: "POST",   pattern: /^\/api\/(?:money\/)?verify$/,                  auth: "session", scope: "read",    handler: handleReceiveMoney },
  { method: "GET",    pattern: /^\/api\/(?:money\/)?verify\/([^/]+)$/,         auth: "session", scope: "read",    handler: handleReceiveMoney },
  { method: "GET",    pattern: /^\/api\/banks$/,                               auth: "session", scope: "read",    handler: handleBanks },
  { method: "POST",   pattern: /^\/api\/banks\/verify$/,                       auth: "session", scope: "bank",    handler: handleBankVerify },
  { method: "GET",    pattern: /^\/api\/history$/,                             auth: "session", scope: "read",    handler: handleHistory },
  { method: "GET",    pattern: /^\/api\/history\/([^/]+)$/,                    auth: "session", scope: "read",    handler: handleHistoryDetail },

  // Telebirr routes & backward compatibility
  ...TELEBIRR_ROUTES,

  // CBE routes
  ...CBE_ROUTES,
]

// Server Factory

export function startServer({ port = 3889, host = "127.0.0.1", logRequests = true } = {}) {
  const server = http.createServer(async (req, res) => {
    const t0 = Date.now()
    let url
    try {
      url = new URL(req.url, `http://${req.headers.host || "localhost"}`)
    } catch {
      return fail(res, 400, "BAD_URL", "Malformed request URL")
    }
    const pathName = url.pathname

    if (logRequests) log.info(`${req.method} ${pathName}`)
    res.on("finish", () => {
      if (logRequests) log.info(`${req.method} ${pathName} → ${res.statusCode} (${Date.now() - t0}ms)`)
    })

    // CORS policy
    const origin = req.headers.origin
    if (!settings.corsOrigins.length || settings.corsOrigins.includes("*")) {
      res.__corsOrigin = origin && settings.corsOrigins.includes("*") ? origin : "*"
    } else if (origin && settings.corsOrigins.includes(origin)) {
      res.__corsOrigin = origin
    } else {
      res.__corsOrigin = null
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": CORS_METHODS,
        "Access-Control-Allow-Headers": CORS_HEADERS,
        Vary: "Origin",
        ...(res.__corsOrigin ? { "Access-Control-Allow-Origin": res.__corsOrigin } : {}),
      })
      return res.end()
    }

    // Public health check and root discovery bypass per-call auth
    if (req.method === "GET" && (pathName === "/health" || pathName === "/")) {
      if (pathName === "/") {
        return sendJson(res, 200, { service: SERVER_NAME, version: SERVER_VERSION, endpoints: ENDPOINT_CATALOG })
      }
      const ctx = {
        req, res, query: url.searchParams, body: {},
        ok: (opts, status = 200) => ok(res, opts, status),
        bizError: (resp, msg, status) => bizError(res, resp, msg, status),
        fail: (status, code, msg, extra) => fail(res, status, code, msg, extra),
      }
      try { return handleHealth(ctx) } catch (e) { return catchUpstream(res, e, "health") }
    }

    // Match route first so bank-verified HTTP signup routes can allow unauthenticated onboarding
    let route = null
    let m = null
    for (const candidateRoute of ROUTES) {
      if (req.method !== candidateRoute.method) continue
      const match = pathName.match(candidateRoute.pattern)
      if (match) {
        route = candidateRoute
        m = match
        break
      }
    }

    // Per-call auth: caller token required everywhere except bank-verified signup when no credential is presented
    const actor = resolveActor(req, res, { allowAnonymousSignup: Boolean(route?.allowSignup) })
    if (!actor) return

    // Rate limiting
    const clientIp = settings.trustProxy && req.headers["x-forwarded-for"]
      ? String(req.headers["x-forwarded-for"]).split(",")[0].trim()
      : req.socket.remoteAddress
    const limitTarget = actor.token
      ? `tok:${actor.token.name || actor.token.id}`
      : `signup:${clientIp || "unknown"}`
    const limitForTarget = actor.token
      ? (actor.token.rateLimitPerMinute ?? settings.rateLimitPerMinute)
      : (settings.rateLimitPerMinute > 0 ? settings.rateLimitPerMinute : 30)
    const retryAfter = rateLimitCheck(`rate:${limitTarget}`, limitForTarget)
    if (retryAfter) {
      res.setHeader("Retry-After", String(retryAfter))
      return fail(res, 429, "RATE_LIMIT_EXCEEDED", `Too many requests: retry in ${retryAfter}s`)
    }

    if (!route) {
      return fail(res, 404, "ROUTE_NOT_FOUND", `No route for ${req.method} ${req.url.split("?")[0]}`)
    }

    const body = ["POST", "DELETE", "PUT"].includes(req.method) ? await readBody(req, res) : {}
    if (body === null) return

    {
      if (actor.type === "caller") {
        // Caller token scopes
        if (route.scope && !(actor.token.scopes || []).includes(route.scope)) {
          return fail(res, 403, "SCOPE_REQUIRED", `Caller token missing scope '${route.scope}'`)
        }

        // Session authentication validation
        const token = actor.token
        const account = token.account || token.accounts?.[token.provider] || null
        const tokenProvider = (token.provider || account?.provider || "").toLowerCase()

        if (route.auth === "telebirr-session") {
          if (tokenProvider && tokenProvider !== "telebirr") {
            return fail(res, 400, "PROVIDER_MISMATCH", `Caller token is linked to ${tokenProvider.toUpperCase()}, but this endpoint is Telebirr-only`)
          }
          if (!account?.token) {
            return fail(res, 401, "ACCOUNT_NOT_LINKED", "This caller token is not linked to a Telebirr account. Log in via /api/telebirr/session/otp/verify")
          }
        } else if (route.auth === "cbe-session") {
          if (tokenProvider && tokenProvider !== "cbe") {
            return fail(res, 400, "PROVIDER_MISMATCH", `Caller token is linked to ${tokenProvider.toUpperCase()}, but this endpoint is CBE-only`)
          }
          if (!account?.accessToken && !account?.token) {
            return fail(res, 401, "ACCOUNT_NOT_LINKED", "This caller token is not linked to a CBE account. Log in via /api/cbe/session/otp/verify")
          }
        } else if (route.auth === "session") {
          if (!account || (!account.token && !account.accessToken)) {
            return fail(res, 401, "ACCOUNT_NOT_LINKED", "This caller token is not linked to any bank account yet. Connect via /api/cbe/session/otp/verify or /api/telebirr/session/otp/verify")
          }
        }
      }

      const ctx = {
        req,
        res,
        params: m.slice(1),
        query: url.searchParams,
        body,
        actor,
        callerToken: actor.token,
        rawToken: actor.rawToken,
        ok: (opts, status = 200) => ok(res, opts, status),
        bizError: (resp, msg, status) => bizError(res, resp, msg, status),
        fail: (status, code, msg, extra) => fail(res, status, code, msg, extra),
      }

      try {
        return await route.handler(ctx)
      } catch (e) {
        return catchUpstream(res, e, `${req.method} ${pathName}`)
      }
    }
  })

  // Periodic config sync & token flush
  const watcher = setInterval(() => {
    try {
      flushCallerUsage()
      facade.syncClients()
    } catch {}
  }, 10_000)
  watcher.unref?.()

  server.on("close", () => {
    clearInterval(watcher)
  })

  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      const exposed = host !== "127.0.0.1" && host !== "localhost"
      const activeTokens = getTokenRecords().filter((t) => !t.revokedAt).length
      log.info(`${SERVER_NAME} listening on http://${host}:${port}`)
      log.info(`Providers: Telebirr (${api.hasSession() ? "Session active" : "No session"}), CBE (${facade.cbe.token ? "Session active" : "No session"})`)
      log.info(`Auth: caller tokens required (${activeTokens} active token${activeTokens === 1 ? "" : "s"} registered; manage via 'npm run auth')`)
      if (exposed && !walletSecretKey()) {
        log.warn("Server binds to public interface without BERGD_WALLET_SECRET configured.")
      }
      resolve(server)
    })
    server.once("error", (e) => {
      if (e.code === "EADDRINUSE") {
        log.error(`Port ${port} already in use: set BERGD_PORT to a free port`)
      }
      reject(e)
    })
  })
}
