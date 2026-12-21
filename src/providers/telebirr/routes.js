/**
 * Bergd API: Telebirr Route Handlers & Route Definitions
 */

import crypto from "node:crypto"
import { api, TelebirrClient, extractTxnId } from "./client.js"
import { isSuccessCode, SESSION_EXPIRED_CODES } from "./helpers.js"
import { loadConfig, saveConfig } from "../../core/config.js"
import { normalizePhone, formatAmount, maskPhone, maskToken } from "../../core/utils.js"
import { encryptPinForStorage, decryptStoredPin, issueCallerToken, bindAccountToCallerToken, parseSignupTokenOptions } from "../../core/vault.js"
import { facade } from "../../core/facade.js"
import { log } from "../../core/log.js"

const isValidPin = (pin) => /^\d{4,12}$/.test(pin)
const getTelebirrClient = (ctx) => facade.getTelebirrClient(ctx?.callerToken, ctx?.rawToken)

function persistTokenPin(recordId, pin, token) {
  if (!pin || !token || !recordId) return false
  try {
    const pinEnc = encryptPinForStorage(pin, token)
    if (!pinEnc) return false
    const cfg = loadConfig()
    const rec = (cfg.callerTokens || []).find((t) => t.id === recordId)
    if (!rec?.account) return false
    rec.account.pinEnc = pinEnc
    delete rec.account.pin
    if (rec.accounts?.telebirr) {
      rec.accounts.telebirr.pinEnc = pinEnc
      delete rec.accounts.telebirr.pin
    }
    saveConfig({ callerTokens: cfg.callerTokens })
    return true
  } catch (e) {
    log.warn(`Telebirr login succeeded but PIN could not be stored: ${e.message}`)
    return false
  }
}

export function tryAutoPersistPin(pin, callerToken = null, rawToken = null) {
  if (!isValidPin(pin)) return false
  try {
    const pinEnc = encryptPinForStorage(pin, rawToken)
    const cfg = loadConfig()

    if (callerToken) {
      const tokenRec = (cfg.callerTokens || []).find((t) => t.id === callerToken.id || t.hash === callerToken.hash)
      if (tokenRec) {
        if (!tokenRec.account) tokenRec.account = { provider: "telebirr" }
        if (pinEnc) {
          tokenRec.account.pinEnc = pinEnc
          delete tokenRec.account.pin
        }
        if (tokenRec.accounts?.telebirr) {
          if (pinEnc) {
            tokenRec.accounts.telebirr.pinEnc = pinEnc
            delete tokenRec.accounts.telebirr.pin
          }
        }
        saveConfig({ callerTokens: cfg.callerTokens })
        return Boolean(pinEnc)
      }
    } else if (pinEnc) {
      saveConfig({ pinEnc }, "telebirr")
      return true
    }
  } catch {}
  return false
}

function resolveCandidateCallerToken(ctx) {
  return {
    callerToken: ctx.callerToken || null,
    candidateToken: ctx.rawToken || null,
  }
}

export function getStoredWalletPin(callerToken = null, rawToken = null) {
  const source = callerToken
    ? (callerToken.account || callerToken.accounts?.telebirr || {})
    : (() => {
        const cfg = loadConfig()
        return {
          pin: cfg.providers?.telebirr?.pin || cfg.pin,
          pinEnc: cfg.providers?.telebirr?.pinEnc || cfg.pinEnc,
        }
      })()

  if (source.pinEnc) {
    try {
      const pin = decryptStoredPin(source.pinEnc, rawToken)
      if (isValidPin(pin)) return { pin }
    } catch {}
  }
  if (source.pin && isValidPin(source.pin)) return { pin: source.pin }
  return { pin: null }
}

export function resolveWalletPin(ctx) {
  let stored
  try {
    stored = getStoredWalletPin(ctx.callerToken, ctx.rawToken)
  } catch (e) {
    ctx.fail(e.status || 400, e.code || "WALLET_PIN_UNAVAILABLE", e.message)
    return null
  }

  if (stored.pin) return stored.pin

  const bodyPin = String(ctx.body?.pin ?? "").trim()
  if (!isValidPin(bodyPin)) {
    ctx.fail(400, "INVALID_PIN", "body.pin must be your 4-12 digit Telebirr PIN (or log in with a PIN so it is stored encrypted)")
    return null
  }

  tryAutoPersistPin(bodyPin, ctx.callerToken, ctx.rawToken)
  return bodyPin
}

export async function handleTelebirrSession(ctx) {
  const client = getTelebirrClient(ctx)
  const cfg = loadConfig()
  const tCfg = cfg.providers?.telebirr || {}
  const isCaller = Boolean(ctx?.callerToken)
  const phone = isCaller ? (client.getPhone() || null) : (client.getPhone() || tCfg.phone || cfg.phone || null)
  const token = client.getToken()
  return ctx.ok({
    data: {
      provider: "telebirr",
      authenticated: client.hasSession(),
      phone: maskPhone(phone),
      deviceId: client.getDeviceId(),
      tokenMasked: maskToken(token),
      language: cfg.language || client.language,
    },
  })
}

export async function handleTelebirrOtpRequest(ctx) {
  const { callerToken } = resolveCandidateCallerToken(ctx)
  const signupOpts = parseSignupTokenOptions(ctx.body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const phone = normalizePhone(
    ctx.body?.phone ||
    callerToken?.phone ||
    callerToken?.account?.phone ||
    ""
  )
  if (phone.length < 9) {
    return ctx.fail(400, "INVALID_PHONE", "body.phone must be an Ethiopian mobile number")
  }

  const deviceId = callerToken?.deviceId || callerToken?.account?.deviceId || crypto.randomBytes(8).toString("hex")
  const client = new TelebirrClient({ isScoped: true, deviceId })

  // If invoked with a caller token, remember the phone number and deviceId on this token for the verify step
  if (callerToken) {
    const cfg = loadConfig()
    const tokens = cfg.callerTokens || []
    const matched = tokens.find((t) => t.id === callerToken.id)
    if (matched) {
      matched.phone = phone
      matched.provider = "telebirr"
      matched.deviceId = deviceId
      matched.account = matched.account || {}
      matched.account.deviceId = deviceId
      saveConfig({ callerTokens: tokens })
    }
  }

  await client.init().catch(() => {})

  // Match telebirr-tui: attempt sendLoginSms first (pairs with v1/login), fallback to sendNewDeviceSms
  let raw = await client.sendLoginSms(phone)
  if (!isSuccessCode(raw?.responseCode)) {
    raw = await client.sendNewDeviceSms(phone)
  }
  if (!isSuccessCode(raw?.responseCode)) return ctx.bizError(raw, "Could not send login SMS")

  let issued = null
  if (!callerToken) {
    issued = issueCallerToken({
      name: signupOpts.name || `telebirr-${phone}`,
      scopes: signupOpts.scopes || ["read", "send", "receive", "bank"],
      provider: "telebirr",
      phone,
    })
    issued.record.deviceId = deviceId
    issued.record.account = { provider: "telebirr", phone, deviceId }
    const cfg = loadConfig()
    saveConfig({ callerTokens: [...(cfg.callerTokens || []), issued.record] })
  }

  return ctx.ok({
    code: raw.responseCode,
    message: raw.responseDesc || "OTP sent via SMS",
    ...(issued ? { token: issued.token } : {}),
    data: {
      phone,
      authenticated: false,
      ...(issued
        ? {
            token: issued.token,
            isNewToken: true,
            provider: "telebirr",
            scopes: issued.record.scopes,
            nextStep: "POST /api/telebirr/session/otp/verify with Authorization: Bearer <token> and { otp, pin? }",
          }
        : {}),
    },
  })
}

export async function handleTelebirrOtpVerify(ctx) {
  const { callerToken, candidateToken } = resolveCandidateCallerToken(ctx)
  const signupOpts = parseSignupTokenOptions(ctx.body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const phone = normalizePhone(
    ctx.body?.phone ||
    callerToken?.phone ||
    callerToken?.account?.phone ||
    ""
  )
  const otp = String(ctx.body?.otp || "").trim()
  const pin = ctx.body?.pin ? String(ctx.body.pin).trim() : null
  if (phone.length < 9) {
    return ctx.fail(400, "INVALID_PHONE", "body.phone must be provided (or requested during OTP dispatch)")
  }
  if (!otp) return ctx.fail(400, "INVALID_OTP", "body.otp is required")
  if (pin && !isValidPin(pin)) {
    return ctx.fail(400, "INVALID_PIN", "body.pin must be your 4-12 digit telebirr PIN")
  }

  const deviceId = callerToken?.deviceId || callerToken?.account?.deviceId || crypto.randomBytes(8).toString("hex")
  const client = new TelebirrClient({ isScoped: true, deviceId })
  await client.init().catch(() => {})

  // 1. Try standard OTP login (v1/login)
  let raw = await client.loginOtp(phone, otp)

  // 2. If loginOtp didn't return a token or failed, try identityVerifyByOtp (v1/ethiopia/identityVerifyByOtp)
  if (!raw?.token && !isSuccessCode(raw?.responseCode)) {
    raw = await client.identityVerifyByOtp(phone, otp)
  }

  // 3. If identity verification succeeded and a PIN was supplied, complete login via PIN
  if ((isSuccessCode(raw?.responseCode) || raw?.forward) && !raw?.token && pin) {
    const pinRes = await client.loginPin(phone, pin)
    if (pinRes?.token || isSuccessCode(pinRes?.responseCode)) {
      raw = pinRes
    }
  }

  if (!isSuccessCode(raw?.responseCode) && !raw?.token) return ctx.bizError(raw, "OTP login failed")

  const sessionToken = raw?.token || client.getToken()

  // Bind Telebirr credentials directly to the provided token (or issue a new tied token)
  const binding = bindAccountToCallerToken({
    tokenCandidate: candidateToken || null,
    provider: "telebirr",
    accountData: {
      phone,
      token: sessionToken,
      deviceId: client.getDeviceId(),
    },
    defaultName: signupOpts.name || `telebirr-${phone}`,
    scopes: signupOpts.scopes,
  })

  const pinStored = pin ? persistTokenPin(binding.record.id, pin, binding.token) : false

  return ctx.ok({
    code: raw.responseCode || "0",
    message: raw.responseDesc || (binding.isNew ? "Telebirr account linked: API token issued" : "Telebirr account tied to token"),
    token: binding.token,
    data: {
      token: binding.token,
      isNewToken: binding.isNew,
      authenticated: true,
      provider: "telebirr",
      phone: maskPhone(phone || client.getPhone()),
      scopes: binding.record.scopes,
      customer: raw.customer || null,
      pinStored,
    },
  })
}

export async function handleTelebirrPinLogin(ctx) {
  const { callerToken, candidateToken } = resolveCandidateCallerToken(ctx)
  const signupOpts = parseSignupTokenOptions(ctx.body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const deviceId = callerToken?.deviceId || callerToken?.account?.deviceId || crypto.randomBytes(8).toString("hex")
  const client = new TelebirrClient({ isScoped: true, deviceId })
  const phone = normalizePhone(ctx.body?.phone || callerToken?.phone || callerToken?.account?.phone || "")
  const pin = String(ctx.body?.pin || "").trim()
  if (phone.length < 9) {
    return ctx.fail(400, "INVALID_PHONE", "body.phone must be set")
  }
  if (!isValidPin(pin)) {
    return ctx.fail(400, "INVALID_PIN", "body.pin must be your 4-12 digit telebirr PIN")
  }

  const raw = await client.loginPin(phone, pin)
  if (!isSuccessCode(raw?.responseCode)) {
    if (raw?.responseCode === "app.token_mismatch") {
      return ctx.fail(409, "TOKEN_MISMATCH", "The telebirr app is active on your phone. Close it or use OTP")
    }
    return ctx.bizError(raw, "PIN login failed")
  }

  const binding = bindAccountToCallerToken({
    tokenCandidate: candidateToken || null,
    provider: "telebirr",
    accountData: {
      phone,
      token: raw.token || client.getToken(),
      deviceId: client.getDeviceId(),
    },
    defaultName: signupOpts.name || `telebirr-${phone}`,
    scopes: signupOpts.scopes,
  })

  const pinStored = persistTokenPin(binding.record.id, pin, binding.token)

  return ctx.ok({
    code: raw.responseCode,
    message: raw.responseDesc || (binding.isNew ? "Telebirr account logged in: API token issued" : "Logged in: token and wallet PIN stored on caller token"),
    token: binding.token,
    data: {
      token: binding.token,
      isNewToken: binding.isNew,
      authenticated: true,
      provider: "telebirr",
      tokenMasked: maskToken(raw.token || client.getToken()),
      phone: maskPhone(phone),
      scopes: binding.record.scopes,
      customer: raw.customer || null,
      pinStored,
    },
  })
}

export async function handleTelebirrRenew(ctx) {
  const client = ctx?.callerToken ? getTelebirrClient(ctx) : api
  const raw = await client.renewSession()
  if (!isSuccessCode(raw?.responseCode)) return ctx.bizError(raw, "Token renewal failed")
  if (ctx.callerToken) {
    const cfg = loadConfig()
    const tokens = cfg.callerTokens || []
    const rec = tokens.find((t) => t.id === ctx.callerToken.id || t.hash === ctx.callerToken.hash)
    if (rec && client.getToken()) {
      if (rec.account && rec.provider === "telebirr") rec.account.token = client.getToken()
      if (rec.accounts?.telebirr) rec.accounts.telebirr.token = client.getToken()
      saveConfig({ callerTokens: tokens })
    }
  }
  return ctx.ok({
    code: raw.responseCode,
    message: raw.responseDesc || "Session token renewed",
    data: { authenticated: client.hasSession(), tokenMasked: maskToken(client.getToken()) },
  })
}

export async function handleTelebirrLogout(ctx) {
  if (ctx.callerToken) {
    getTelebirrClient(ctx).logout().catch(() => {})
    const cfg = loadConfig()
    const tokens = cfg.callerTokens || []
    const rec = tokens.find((t) => t.id === ctx.callerToken.id || t.hash === ctx.callerToken.hash)
    if (rec) {
      if (rec.account && rec.provider === "telebirr") {
        rec.account.token = null
        rec.account.pinEnc = null
        delete rec.account.pin
      }
      if (rec.accounts?.telebirr) {
        rec.accounts.telebirr.token = null
        rec.accounts.telebirr.pinEnc = null
        delete rec.accounts.telebirr.pin
      }
      saveConfig({ callerTokens: tokens })
    }
    return ctx.ok({
      code: "OK",
      message: "Logged out: telebirr session cleared for caller token",
      data: { authenticated: false },
    })
  }

  api.logout().catch(() => {})
  api.setToken(null)
  saveConfig({ pinEnc: null, token: null }, "telebirr")
  return ctx.ok({ code: "OK", message: "Logged out: telebirr session cleared", data: { authenticated: false } })
}

export async function handleTelebirrRaw(ctx) {
  const endpoint = ctx.body.endpoint
  if (!endpoint) return ctx.fail(400, "INVALID_ENDPOINT", "body.endpoint is required (e.g. 'v1/queryBalance')")
  const client = getTelebirrClient(ctx)
  const raw = await client.raw(endpoint, ctx.body.body || {})
  const code = raw?.responseCode || raw?.jsonContent?.responseCode
  if (code != null && !isSuccessCode(code)) {
    return ctx.bizError(raw, raw?.responseDesc || raw?.jsonContent?.responseDesc || "Raw gateway request failed")
  }
  return ctx.ok({
    code: String(code ?? "OK"),
    message: raw?.responseDesc || raw?.jsonContent?.responseDesc || "ok",
    data: raw,
  })
}

export async function handleTelebirrRecents(ctx) {
  const client = getTelebirrClient(ctx)
  const raw = await client.queryRecentTransfer()
  if (!isSuccessCode(raw?.responseCode)) return ctx.bizError(raw, "Failed to list recent transfers")
  return ctx.ok({ code: raw.responseCode, message: raw.responseDesc || "ok", data: { recents: raw?.recentTransfers || [] } })
}

export async function handleTelebirrBankSend(ctx) {
  const bankCode = String(ctx.body.bankCode ?? ctx.body.bankShortCode ?? "").trim()
  if (!bankCode) return ctx.fail(400, "INVALID_BANK", "body.bankCode is required (see GET /api/banks)")
  const accountNo = String(ctx.body.accountNo ?? "").trim()
  if (!accountNo) return ctx.fail(400, "INVALID_ACCOUNT", "body.accountNo is required")

  let amount
  try {
    amount = formatAmount(ctx.body.amount)
  } catch (e) {
    return ctx.fail(400, "INVALID_AMOUNT", e.message)
  }

  const pin = resolveWalletPin(ctx)
  if (!pin) return

  const client = getTelebirrClient(ctx)
  let holderName = String(ctx.body.holderName ?? "").trim()
  let prepayId = ctx.body.prepayId || null
  if (!prepayId) {
    const pre = await client.preTransferToBank(bankCode, accountNo, amount, holderName)
    if (!isSuccessCode(pre?.responseCode)) return ctx.bizError(pre, "Bank transfer pre-check failed")
    holderName = holderName || pre?.holderName || ""
    prepayId = pre?.prepayId || null
  }

  const raw = await client.transferToBank(bankCode, accountNo, amount, pin, prepayId, holderName)
  if (!isSuccessCode(raw?.responseCode)) return ctx.bizError(raw, "Bank transfer failed")

  const { txnId, orderRef } = extractTxnId(raw, prepayId)
  return ctx.ok({
    code: raw.responseCode,
    message: raw.responseDesc || "Bank transfer completed",
    data: { txnId, orderRef, prepayId, bankCode, accountNo, amount, currency: "ETB", holderName, status: "completed" },
  })
}

export const TELEBIRR_ROUTES = [
  // Namespaced under /api/telebirr/*
  { method: "GET",    pattern: /^\/api\/telebirr\/session$/,                     auth: "none", scope: "read",                       handler: handleTelebirrSession },
  { method: "POST",   pattern: /^\/api\/telebirr\/session\/otp\/request$/,       auth: "none",                  allowSignup: true,  handler: handleTelebirrOtpRequest },
  { method: "POST",   pattern: /^\/api\/telebirr\/session\/otp\/verify$/,        auth: "none",                                      handler: handleTelebirrOtpVerify },
  { method: "POST",   pattern: /^\/api\/telebirr\/session\/pin$/,                auth: "none",                  allowSignup: true,  handler: handleTelebirrPinLogin },
  { method: "POST",   pattern: /^\/api\/telebirr\/session\/renew$/,              auth: "telebirr-session",                          handler: handleTelebirrRenew },
  { method: "POST",   pattern: /^\/api\/telebirr\/session\/logout$/,             auth: "none",                                      handler: handleTelebirrLogout },
  { method: "DELETE", pattern: /^\/api\/telebirr\/session$/,                     auth: "none",                                      handler: handleTelebirrLogout },

  // Backward compatible root aliases (/api/session/*)
  { method: "GET",    pattern: /^\/api\/session$/,                               auth: "none", scope: "read",                       handler: handleTelebirrSession },
  { method: "POST",   pattern: /^\/api\/session\/otp\/request$/,                 auth: "none",                  allowSignup: true,  handler: handleTelebirrOtpRequest },
  { method: "POST",   pattern: /^\/api\/session\/otp\/verify$/,                  auth: "none",                                      handler: handleTelebirrOtpVerify },
  { method: "POST",   pattern: /^\/api\/session\/pin$/,                          auth: "none",                  allowSignup: true,  handler: handleTelebirrPinLogin },
  { method: "POST",   pattern: /^\/api\/session\/renew$/,                        auth: "telebirr-session",                          handler: handleTelebirrRenew },
  { method: "POST",   pattern: /^\/api\/session\/logout$/,                       auth: "none",                                      handler: handleTelebirrLogout },
  { method: "DELETE", pattern: /^\/api\/session$/,                               auth: "none",                                      handler: handleTelebirrLogout },

  // Recents (Telebirr)
  { method: "GET",    pattern: /^\/api\/money\/recents$/,                        auth: "telebirr-session", scope: "read",    handler: handleTelebirrRecents },

  // Raw pass-through
  { method: "POST",   pattern: /^\/api\/raw$/,                                   auth: "telebirr-session", scope: "raw",     handler: handleTelebirrRaw },
  { method: "POST",   pattern: /^\/api\/telebirr\/raw$/,                         auth: "telebirr-session", scope: "raw",     handler: handleTelebirrRaw },
]
