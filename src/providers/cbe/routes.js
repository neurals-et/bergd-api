/**
 * Bergd API: CBE Route Handlers & Route Definitions
 */

import { facade } from "../../core/facade.js"
import { CbeClient } from "./client.js"
import { generateCbeDeviceId } from "./crypto.js"
import { extractCbeAccounts, normalizeCbeAccount } from "./helpers.js"
import { loadConfig, saveConfig } from "../../core/config.js"
import { maskPhone, maskToken, normalizePhone, formatAmount } from "../../core/utils.js"
import { encryptSecret, walletSecretKey, issueCallerToken, bindAccountToCallerToken, parseSignupTokenOptions } from "../../core/vault.js"
import { log } from "../../core/log.js"

// ── Auth helpers ────────────────────────────────────────────────────────────

function callerAccount(callerToken) {
  return callerToken?.account || callerToken?.accounts?.cbe || null
}

function resolveCaller(ctx) {
  return {
    callerToken: ctx.callerToken || null,
    candidateToken: ctx.rawToken || null,
  }
}

function parseValidAmount(ctx, rawAmount) {
  try {
    return formatAmount(rawAmount)
  } catch (err) {
    ctx.fail(400, "INVALID_AMOUNT", err.message)
    return null
  }
}

/**
 * Build a short-lived client from a caller record. Auth endpoints run before
 * the account is fully linked, so they cannot use facade.getCbeClient() (which
 * requires a final session token).
 */
function buildClientFromState(state = {}) {
  const base = facade.cbe
  return new CbeClient({
    apiBase: state.apiBase || base.apiBase,
    appId: state.appId || base.appId,
    appVersion: state.appVersion || base.appVersion,
    deviceModel: state.deviceModel || base.deviceModel,
    deviceId: state.deviceId || generateCbeDeviceId(),
    phone: state.phone || null,
    accountNumber: state.accountNumber || null,
    token: state.accessToken ?? state.token ?? null,
    tokenIssuedAt: state.tokenIssuedAt,
    tokenExpiresIn: state.tokenExpiresIn,
    twoFactorToken: state.twoFactorToken || null,
    twoFactorValidTo: state.twoFactorValidTo || null,
    refreshToken: state.refreshToken || null,
    refreshTokenIssuedAt: state.refreshTokenIssuedAt,
    refreshTokenExpiresIn: state.refreshTokenExpiresIn,
    interimToken: state.interimToken || null,
    interimIssuedAt: state.interimIssuedAt,
    interimExpiresIn: state.interimExpiresIn,
    handshakeId: state.handshakeId || null,
    fullName: state.fullName || null,
    customerId: state.customerId || null,
  })
}

function buildAuthClient(callerToken) {
  const acc = callerAccount(callerToken) || {}
  return buildClientFromState({
    ...acc,
    phone: acc.phone || callerToken?.phone || null,
  })
}

function resolveAuthClient(ctx) {
  const { callerToken, candidateToken } = resolveCaller(ctx)
  return {
    callerToken,
    candidateToken,
    client: callerToken ? buildAuthClient(callerToken) : buildClientFromState({}),
  }
}

function createUnlinkedCbeToken({ phone, signupOpts = {} }) {
  const issued = issueCallerToken({
    name: signupOpts.name || `cbe-${phone}`,
    scopes: signupOpts.scopes || ["read", "send", "receive", "bank"],
    provider: "cbe",
    phone,
  })
  const cfg = loadConfig()
  saveConfig({ callerTokens: [...(cfg.callerTokens || []), issued.record] })
  return issued
}

/** Persist auth fields onto the caller token record (never the plain secret). */
function updateCallerAccount(callerToken, accountData = {}, phone = null) {
  if (!callerToken) return null
  const cfg = loadConfig()
  const tokens = cfg.callerTokens || []
  const matched = tokens.find((t) => t.id === callerToken.id)
  if (!matched) return null

  const clean = Object.fromEntries(
    Object.entries(accountData).filter(([, value]) => value !== undefined),
  )
  matched.provider = "cbe"
  if (phone) matched.phone = phone
  else if (clean.phone) matched.phone = clean.phone
  matched.account = { ...(matched.account || matched.accounts?.cbe || {}), ...clean }
  matched.accounts = { ...(matched.accounts || {}), cbe: matched.account }
  saveConfig({ callerTokens: tokens })
  return matched
}

function accountDataFromClient(client, extra = {}) {
  return {
    provider: "cbe",
    phone: client.phone || null,
    accountNumber: client.accountNumber || null,
    accessToken: client.token || null,
    token: client.token || null,
    tokenIssuedAt: client.tokenIssuedAt || null,
    tokenExpiresIn: client.tokenExpiresIn || null,
    twoFactorToken: client.twoFactorToken || null,
    twoFactorValidTo: client.twoFactorValidTo || null,
    refreshToken: client.refreshToken || null,
    refreshTokenIssuedAt: client.refreshTokenIssuedAt || null,
    refreshTokenExpiresIn: client.refreshTokenExpiresIn || null,
    deviceId: client.getDeviceId(),
    deviceModel: client.deviceModel,
    appId: client.appId,
    appVersion: client.appVersion,
    handshakeId: client.handshakeId || null,
    fullName: client.fullName || null,
    customerId: client.customerId || null,
    ...extra,
  }
}

/** Persist the PIN-step interim bearer separately (never as accessToken). */
function persistInterim(callerToken, client, phone, pinEnc = null) {
  if (!callerToken) return null
  return updateCallerAccount(
    callerToken,
    {
      phone,
      deviceId: client.getDeviceId(),
      deviceModel: client.deviceModel,
      appId: client.appId,
      appVersion: client.appVersion,
      interimToken: client.token || null,
      interimIssuedAt: client.tokenIssuedAt || null,
      interimExpiresIn: client.tokenExpiresIn || null,
      refreshToken: client.refreshToken || null,
      refreshTokenIssuedAt: client.refreshTokenIssuedAt || null,
      refreshTokenExpiresIn: client.refreshTokenExpiresIn || null,
      ...(pinEnc ? { pinEnc } : {}),
    },
    phone,
  )
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * Adopt the final data-session bearer. CBE may return a distinct JWT, a
 * response-header token, or nothing but a confirmed 2FA token; in the last
 * case the interim PIN bearer is promoted in place (exactly like cbe-tui).
 */
function adoptBearer(client, result = {}) {
  const deviceToken = client.twoFactorToken || result?.deviceToken || null
  const issued = client.getIssuedToken()
  const sessionToken =
    result?.sessionToken && result.sessionToken !== deviceToken
      ? result.sessionToken
      : issued && issued !== deviceToken
      ? issued
      : null

  if (sessionToken) {
    const seconds = numberOrNull(result?.expiresIn) || numberOrNull(result?.accessTokenExpiresIn)
    client.setToken(sessionToken, seconds || undefined)
    return sessionToken
  }
  if (client.hasInterimToken()) return client.promoteInterimToken()
  if (client.token) {
    const seconds = numberOrNull(result?.expiresIn) || numberOrNull(result?.accessTokenExpiresIn)
    client.setToken(client.token, seconds || undefined)
    return client.token
  }
  return null
}

async function discoverPrimaryAccount(client) {
  if (client.accountNumber) return client.accountNumber
  try {
    const res = await client.getAccounts()
    const list = extractCbeAccounts(res)
    const first = list.map(normalizeCbeAccount).find((account) => account.accountId)
    return first?.accountId || null
  } catch {
    return null
  }
}

function authStateData(client, { phone = null, accountNumber = null } = {}) {
  const state = client.getAuthState()
  return {
    provider: "cbe",
    authenticated: Boolean(client.token && !client.hasInterimToken()),
    interim: client.hasInterimToken(),
    phone: maskPhone(phone || client.phone || null),
    accountNumber: accountNumber || client.accountNumber || null,
    tokenMasked: maskToken(client.token),
    tokenExpiresIn: state.tokenExpiresIn,
    sessionAgeMs: state.sessionAgeMs,
    sessionExpiresInSec: state.sessionExpiresInSec,
    sessionExpired: state.sessionExpired,
    twoFactorTokenPresent: state.twoFactorTokenPresent,
    twoFactorValidTo: state.twoFactorValidTo,
    refreshTokenPresent: state.refreshTokenPresent,
    refreshTokenExpiresIn: state.refreshTokenExpiresIn,
    deviceId: state.deviceId,
    deviceModel: state.deviceModel,
    handshakeId: state.handshakeId,
  }
}

function respondAuthError(ctx, error, fallback = "CBE authentication failed") {
  if (!error) return ctx.fail(502, "CBE_UPSTREAM_ERROR", fallback)
  if (
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    error.code === "UND_ERR_ABORTED"
  ) {
    return ctx.fail(504, "UPSTREAM_TIMEOUT", "CBE gateway did not respond in time")
  }
  const status = Number(error.status)
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return ctx.fail(status, error.code || "CBE_AUTH_FAILED", error.message || fallback, {
      reason: error.upstream?.reason || error.upstream?.message || error.message || fallback,
    })
  }
  return ctx.fail(502, error.code || "CBE_UPSTREAM_ERROR", error.message || fallback)
}

async function finalizeAuthentication({
  ctx,
  client,
  callerToken,
  candidateToken,
  signupOpts = {},
  pinEnc = null,
  result = null,
  phone = null,
  message = "CBE session authenticated",
  extraData = {},
}) {
  const user = result?.user || result?.data?.user || null
  if (user?.fullName || user?.customerId) {
    client.setProfile(user.fullName, user.customerId)
  }

  const accountNumber = await discoverPrimaryAccount(client)
  if (accountNumber) client.accountNumber = accountNumber

  const accountData = accountDataFromClient(client, {
    interimToken: null,
    interimIssuedAt: null,
    interimExpiresIn: null,
    verificationId: null,
    verificationExpiresAt: null,
    ...(pinEnc ? { pinEnc } : {}),
  })

  if (callerToken) {
    let record = updateCallerAccount(callerToken, accountData, phone)
    let binding = { token: candidateToken || null, record, isNew: false }
    if (candidateToken) {
      binding = bindAccountToCallerToken({
        tokenCandidate: candidateToken,
        provider: "cbe",
        accountData,
        defaultName: signupOpts.name || (phone ? `cbe-${phone}` : "cbe-account"),
        scopes: signupOpts.scopes,
      })
    }
    return ctx.ok({
      message: binding.isNew ? `${message}: API token issued` : message,
      ...(binding.token ? { token: binding.token } : {}),
      data: {
        ...authStateData(client, { phone, accountNumber }),
        authenticated: true,
        interim: false,
        ...extraData,
        ...(binding.token ? { token: binding.token } : {}),
        isNewToken: Boolean(binding.isNew),
        scopes: binding.record?.scopes || [],
        user,
      },
    })
  }

  const binding = bindAccountToCallerToken({
    tokenCandidate: null,
    provider: "cbe",
    accountData,
    defaultName: signupOpts.name || (phone ? `cbe-${phone}` : "cbe-account"),
    scopes: signupOpts.scopes || null,
  })

  return ctx.ok({
    message: `${message}: API token issued`,
    token: binding.token,
    data: {
      ...authStateData(client, { phone, accountNumber }),
      authenticated: true,
      interim: false,
      ...extraData,
      token: binding.token,
      isNewToken: true,
      scopes: binding.record?.scopes || [],
      user,
    },
  })
}

// ── Session handlers ────────────────────────────────────────────────────────

export async function handleCbeSession(ctx) {
  const { client, callerToken } = resolveAuthClient(ctx)
  const acc = callerAccount(callerToken) || {}
  const phone =
    acc.phone || callerToken?.phone || client.phone || (!callerToken ? facade.cbe.phone : null)
  const accountNumber = acc.accountNumber || client.accountNumber || null
  return ctx.ok({
    data: {
      ...authStateData(client, { phone, accountNumber }),
      apiBase: client.apiBase,
    },
  })
}

export async function handleCbePinLogin(ctx) {
  const body = ctx.body || {}
  const signupOpts = parseSignupTokenOptions(body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const { client, callerToken, candidateToken } = resolveAuthClient(ctx)
  const acc = callerAccount(callerToken) || {}
  const previousPhone = normalizePhone(acc.phone || callerToken?.phone || null)
  const phone = normalizePhone(body.phone || acc.phone || callerToken?.phone || null)
  if (!phone || phone.length < 9) {
    return ctx.fail(400, "INVALID_PHONE", "Valid Ethiopian phone number is required")
  }
  const pin = String(body.pin || "").trim()
  if (!pin || pin.length < 4) {
    return ctx.fail(400, "INVALID_PIN", "body.pin must be at least 4 digits")
  }

  let result
  try {
    result = await client.signInPin(phone, pin)
  } catch (error) {
    return respondAuthError(ctx, error, "CBE PIN sign-in failed")
  }
  if (!client.token) {
    return ctx.fail(401, "CBE_AUTH_FAILED", result?.reason || result?.message || "CBE rejected the PIN")
  }

  let pinEnc = null
  if (walletSecretKey()) {
    try {
      pinEnc = encryptSecret(pin)
    } catch {}
  }

  // Keep the interim bearer separate from any previously persisted session.
  if (callerToken) persistInterim(callerToken, client, phone, pinEnc)

  const tfaRequired = result?.tfaRequired
  if (tfaRequired === false) {
    adoptBearer(client, result)
    return finalizeAuthentication({
      ctx,
      client,
      callerToken,
      candidateToken,
      signupOpts,
      pinEnc,
      result,
      phone,
      message: "PIN accepted: CBE did not require two-factor authentication",
      extraData: { otpRequired: false, twoFactorRequired: false, deviceTrusted: false },
    })
  }

  // Known device (only when authenticating with an already-bound caller token).
  const samePhone = !previousPhone || previousPhone === phone
  if (callerToken && samePhone && client.twoFactorToken) {
    let trusted = false
    try {
      trusted = await client.probeTrustedDevice()
    } catch {}
    if (trusted) {
      adoptBearer(client, result)
      return finalizeAuthentication({
        ctx,
        client,
        callerToken,
        candidateToken,
        signupOpts,
        result,
        phone,
        message: "Trusted device recognized: signed in with PIN (SMS OTP skipped)",
        extraData: { otpRequired: false, deviceTrusted: true, twoFactorTokenPresent: true },
      })
    }
  }

  // Unknown or expired device: complete SMS OTP and the required passphrase.
  // The route auto-dispatches the code like the official app.
  let otpResult = null
  let otpError = null
  try {
    otpResult = await client.requestOtp(phone)
  } catch (error) {
    otpError = error.message || "CBE OTP request failed"
    log.warn(`CBE OTP request failed for ${maskPhone(phone)}: ${otpError}`)
  }

  const verificationId = otpResult?.verificationId || otpResult?.tfaToken || null
  let activeToken = callerToken
  let issuedNewToken = null
  if (!activeToken) {
    const issued = createUnlinkedCbeToken({ phone, signupOpts })
    activeToken = issued.record
    issuedNewToken = issued.token
    persistInterim(activeToken, client, phone, pinEnc)
  }

  updateCallerAccount(
    activeToken,
    {
      phone,
      verificationId,
      verificationExpiresAt: otpResult?.expiryTime || null,
      refreshToken: client.refreshToken || null,
      refreshTokenIssuedAt: client.refreshTokenIssuedAt || null,
      refreshTokenExpiresIn: client.refreshTokenExpiresIn || null,
    },
    phone,
  )

  return ctx.ok({
    message: otpError
      ? "PIN accepted, but CBE could not send the SMS OTP"
      : "PIN accepted. SMS OTP required.",
    ...(issuedNewToken ? { token: issuedNewToken } : {}),
    data: {
      ...authStateData(client, { phone }),
      authenticated: false,
      interim: true,
      otpRequired: true,
      otpSent: Boolean(otpResult),
      verificationId,
      tfaToken: otpResult?.tfaToken || verificationId,
      expiryTime: otpResult?.expiryTime || null,
      passphraseConfigured: otpResult?.passphraseConfigured === true,
      ...(issuedNewToken
        ? {
            token: issuedNewToken,
            isNewToken: true,
            scopes: activeToken.scopes,
          }
        : {}),
      nextStep: verificationId
        ? (issuedNewToken
            ? "POST /api/cbe/session/otp/verify with Authorization: Bearer <token> and { verificationId, otp }"
            : "POST /api/cbe/session/otp/verify with { verificationId, otp }")
        : "POST /api/cbe/session/otp/request to retry",
      ...(otpError ? { warning: otpError } : {}),
      ...(otpResult && !verificationId
        ? { warning: "CBE accepted the OTP request but returned no verificationId" }
        : {}),
    },
  })
}

export async function handleCbeOtpRequest(ctx) {
  const body = ctx.body || {}
  const signupOpts = parseSignupTokenOptions(body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  let { client, callerToken } = resolveAuthClient(ctx)
  const acc = callerAccount(callerToken) || {}
  const phone = normalizePhone(
    body.phone || acc.phone || callerToken?.phone || null,
  )
  if (!phone || phone.length < 9) {
    return ctx.fail(400, "INVALID_PHONE", "Valid Ethiopian phone number is required")
  }

  let pinEnc = null
  if (!client.hasInterimToken()) {
    const pin = body.pin ? String(body.pin).trim() : ""
    if (!pin || pin.length < 4) {
      return ctx.fail(
        409,
        "INTERIM_TOKEN_REQUIRED",
        "Start with POST /api/cbe/session/pin (or send body.pin) before requesting an OTP",
      )
    }
    try {
      const signIn = await client.signInPin(phone, pin)
      if (!client.token) {
        return ctx.fail(401, "CBE_AUTH_FAILED", signIn?.reason || "CBE rejected the PIN")
      }
      if (walletSecretKey()) {
        try {
          pinEnc = encryptSecret(pin)
        } catch {}
      }
    } catch (error) {
      return respondAuthError(ctx, error, "CBE PIN sign-in failed")
    }
  }

  let result
  try {
    result = await client.requestOtp(phone)
  } catch (error) {
    return respondAuthError(ctx, error, "CBE OTP request failed")
  }

  const verificationId = result?.verificationId || result?.tfaToken || null
  if (!verificationId) {
    return ctx.fail(
      502,
      "OTP_VERIFICATION_ID_MISSING",
      "CBE accepted the OTP request but returned no verificationId",
    )
  }

  let activeToken = callerToken
  let issuedNewToken = null
  if (!activeToken) {
    const issued = createUnlinkedCbeToken({ phone, signupOpts })
    activeToken = issued.record
    issuedNewToken = issued.token
  }
  if (pinEnc || issuedNewToken) {
    persistInterim(activeToken, client, phone, pinEnc)
  }

  updateCallerAccount(
    activeToken,
    {
      phone,
      verificationId,
      verificationExpiresAt: result?.expiryTime || null,
    },
    phone,
  )

  return ctx.ok({
    message: "CBE SMS OTP sent",
    ...(issuedNewToken ? { token: issuedNewToken } : {}),
    data: {
      ...authStateData(client, { phone }),
      authenticated: false,
      interim: true,
      otpRequired: true,
      otpSent: true,
      verificationId,
      tfaToken: result?.tfaToken || verificationId,
      expiryTime: result?.expiryTime || null,
      passphraseConfigured: result?.passphraseConfigured === true,
      ...(issuedNewToken
        ? {
            token: issuedNewToken,
            isNewToken: true,
            scopes: activeToken.scopes,
          }
        : {}),
      nextStep: issuedNewToken
        ? "POST /api/cbe/session/otp/verify with Authorization: Bearer <token> and { verificationId, otp }"
        : "POST /api/cbe/session/otp/verify with { verificationId, otp }",
    },
  })
}

export async function handleCbeOtpVerify(ctx) {
  const body = ctx.body || {}
  const signupOpts = parseSignupTokenOptions(body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const { client, callerToken, candidateToken } = resolveAuthClient(ctx)
  const acc = callerAccount(callerToken) || {}
  const verificationId =
    body.verificationId || body.tfaToken || body.tfa_token || acc.verificationId || null
  const otp = String(body.otp || body.code || "").trim()
  if (!verificationId || !otp) {
    return ctx.fail(400, "INVALID_INPUT", "verificationId and otp are required")
  }
  if (!client.hasInterimToken()) {
    return ctx.fail(
      409,
      "INTERIM_TOKEN_REQUIRED",
      "Start with POST /api/cbe/session/pin before verifying the OTP",
    )
  }

  let result
  try {
    result = await client.verifyOtp(verificationId, otp)
  } catch (error) {
    return respondAuthError(ctx, error, "CBE OTP verification failed")
  }

  const deviceToken = result?.deviceToken || result?.token || client.twoFactorToken || null
  if (!deviceToken && !result?.sessionToken) {
    return ctx.fail(
      502,
      "OTP_TOKEN_MISSING",
      result?.reason || "CBE verified the OTP but returned no device or session token",
    )
  }

  const phone = normalizePhone(
    body.phone || acc.phone || callerToken?.phone || null,
  )
  updateCallerAccount(
    callerToken,
    {
      twoFactorToken: deviceToken || null,
      twoFactorValidTo: client.twoFactorValidTo || null,
      verificationId: null,
      verificationExpiresAt: null,
    },
    phone || null,
  )

  if (result?.passphraseRequired) {
    if (!deviceToken) {
      return ctx.fail(
        502,
        "DEVICE_TOKEN_MISSING",
        "CBE requires the passphrase step but did not return the device token",
      )
    }
    return ctx.ok({
      message: "OTP verified. Account passphrase required.",
      data: {
        ...authStateData(client, { phone }),
        authenticated: false,
        interim: true,
        otpVerified: true,
        passphraseRequired: true,
        deviceTokenMasked: maskToken(deviceToken),
        nextStep: "POST /api/cbe/session/passphrase with Authorization: Bearer <token> and { passphrase }",
      },
    })
  }

  const bearer = adoptBearer(client, result)
  if (!bearer) {
    return ctx.fail(
      502,
      "SESSION_TOKEN_MISSING",
      result?.reason || "CBE did not return or retain a usable session bearer",
    )
  }

  return finalizeAuthentication({
    ctx,
    client,
    callerToken,
    candidateToken,
    signupOpts,
    result,
    phone,
    message: "CBE session authenticated",
    extraData: { otpRequired: false, otpVerified: true, passphraseRequired: false },
  })
}

export async function handleCbePassphrase(ctx) {
  const body = ctx.body || {}
  const signupOpts = parseSignupTokenOptions(body)
  if (signupOpts.error) return ctx.fail(400, signupOpts.error.code, signupOpts.error.message)

  const { client, callerToken, candidateToken } = resolveAuthClient(ctx)
  const acc = callerAccount(callerToken) || {}
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : ""
  const deviceToken = String(
    body.token || body.tfaToken || acc.twoFactorToken || client.twoFactorToken || "",
  ).trim()

  if (!passphrase) {
    return ctx.fail(400, "INVALID_PASSPHRASE", "body.passphrase is required")
  }
  if (!deviceToken) {
    return ctx.fail(
      409,
      "TWO_FACTOR_TOKEN_REQUIRED",
      "Verify the SMS OTP first: no 6-month device token is held",
    )
  }
  if (!client.hasInterimToken()) {
    return ctx.fail(
      409,
      "INTERIM_TOKEN_REQUIRED",
      "Start with POST /api/cbe/session/pin: the passphrase step needs the interim sign-in bearer",
    )
  }

  let result
  try {
    result = await client.verifyPassphrase(deviceToken, passphrase)
  } catch (error) {
    return respondAuthError(ctx, error, "CBE passphrase verification failed")
  }
  if (result?.status === "ERROR") {
    return ctx.fail(
      401,
      "CBE_PASSPHRASE_REJECTED",
      result?.reason || result?.message || "CBE rejected the passphrase",
    )
  }

  const phone = normalizePhone(
    body.phone || acc.phone || callerToken?.phone || null,
  )
  const bearer = adoptBearer(client, result)
  if (!bearer) {
    return ctx.fail(
      502,
      "SESSION_TOKEN_MISSING",
      result?.reason || "CBE verified the passphrase but returned no usable session bearer",
    )
  }

  return finalizeAuthentication({
    ctx,
    client,
    callerToken,
    candidateToken,
    signupOpts,
    result,
    phone,
    message: "CBE 2FA passphrase verified: session authenticated",
    extraData: { otpVerified: true, passphraseRequired: false, passphraseVerified: true },
  })
}

export async function handleCbeRefresh(ctx) {
  const { client, callerToken } = resolveAuthClient(ctx)
  if (!client.refreshToken) {
    return ctx.fail(
      400,
      "REFRESH_TOKEN_MISSING",
      "No CBE refresh token held: sign in with PIN to obtain one",
    )
  }

  let result
  try {
    result = await client.refreshSession()
  } catch (error) {
    return respondAuthError(ctx, error, "CBE session refresh failed")
  }

  if (!result?.refreshed) {
    if (callerToken) {
      updateCallerAccount(callerToken, {
        accessToken: client.token || null,
        token: client.token || null,
        tokenIssuedAt: client.tokenIssuedAt || null,
        tokenExpiresIn: client.tokenExpiresIn || null,
        refreshToken: client.refreshToken || null,
        refreshTokenIssuedAt: client.refreshTokenIssuedAt || null,
        refreshTokenExpiresIn: client.refreshTokenExpiresIn || null,
      })
    }
    return ctx.fail(
      401,
      "REFRESH_FAILED",
      result?.reason || "CBE rejected the refresh token",
      { refreshTokenPresent: Boolean(client.refreshToken) },
    )
  }

  if (callerToken) {
    updateCallerAccount(
      callerToken,
      accountDataFromClient(client, {
        interimToken: null,
        interimIssuedAt: null,
        interimExpiresIn: null,
      }),
      client.phone || null,
    )
  }

  return ctx.ok({
    message: "CBE session refreshed",
    data: {
      ...authStateData(client, { phone: client.phone }),
      authenticated: true,
      interim: false,
      refreshed: true,
    },
  })
}

export async function handleCbeTrustedDeviceProbe(ctx) {
  const { client } = resolveAuthClient(ctx)
  if (!client.hasInterimToken()) {
    return ctx.fail(
      409,
      "INTERIM_TOKEN_REQUIRED",
      "Device trust is probed with the fresh PIN interim bearer",
    )
  }
  if (!client.twoFactorToken) {
    return ctx.ok({
      data: {
        trusted: false,
        reason: "No 6-month device token held for this account",
        phone: maskPhone(client.phone),
        deviceId: client.getDeviceId(),
      },
    })
  }
  const trusted = await client.probeTrustedDevice()
  return ctx.ok({
    data: {
      trusted,
      phone: maskPhone(client.phone),
      deviceId: client.getDeviceId(),
      twoFactorTokenPresent: true,
      twoFactorValidTo: client.twoFactorValidTo,
    },
  })
}

export async function handleCbeLogout(ctx) {
  const body = ctx.body || {}
  const forgetDevice = body.forgetDevice === true || body.forgetDevice === "true"
  const { callerToken } = resolveCaller(ctx)

  if (callerToken) {
    updateCallerAccount(
      callerToken,
      {
        accessToken: null,
        token: null,
        tokenIssuedAt: null,
        tokenExpiresIn: null,
        refreshToken: null,
        refreshTokenIssuedAt: null,
        refreshTokenExpiresIn: null,
        interimToken: null,
        interimIssuedAt: null,
        interimExpiresIn: null,
        verificationId: null,
        verificationExpiresAt: null,
        pinEnc: null,
        ...(forgetDevice ? { twoFactorToken: null, twoFactorValidTo: null } : {}),
      },
      null,
    )
    return ctx.ok({
      message: "CBE session cleared for caller token",
      data: { forgottenDevice: forgetDevice },
    })
  }

  facade.cbe.clearSession({ forgetDevice })
  facade.cbe.setHandshakeId(null)
  saveConfig({ handshakeId: null, pinEnc: null }, "cbe")
  return ctx.ok({
    message: forgetDevice
      ? "CBE session and device trust cleared"
      : "CBE session cleared (device trust retained)",
    data: { forgottenDevice: forgetDevice },
  })
}

const getCbeClient = (ctx) => facade.getCbeClient(ctx?.callerToken)

export async function handleCbeAccounts(ctx) {
  const res = await getCbeClient(ctx).getAccounts()
  return ctx.ok({ data: res })
}

export async function handleCbeLookup(ctx) {
  const acc = ctx.params[0]
  if (!acc) return ctx.fail(400, "INVALID_ACCOUNT", "Account number is required")
  const res = await getCbeClient(ctx).lookupAccountInfo(acc)
  return ctx.ok({ data: res })
}

export async function handleCbeTransferInternal(ctx) {
  const { fromAccount, toAccount, to, amount, reason, remarks } = ctx.body
  const destination = toAccount || to
  if (!destination) return ctx.fail(400, "INVALID_ACCOUNT", "toAccount is required")
  const cleanAmount = parseValidAmount(ctx, amount)
  if (!cleanAmount) return
  const client = getCbeClient(ctx)
  const from = fromAccount || client.accountNumber
  const note = remarks ?? reason ?? ""
  const res = await client.transferInternal(from, destination, parseFloat(cleanAmount), note)
  if (res?.status && res.status !== "SUCCESS") return ctx.bizError(res, "Internal transfer failed")
  return ctx.ok({ message: "Transfer completed", data: res })
}

export async function handleCbeTransferExternal(ctx) {
  const { fromAccount, bank, bankCode, toAccount, to, amount, reason, remarks } = ctx.body
  const destination = toAccount || to
  const targetBank = bank || bankCode
  if (!destination) return ctx.fail(400, "INVALID_ACCOUNT", "toAccount is required")
  if (!targetBank) return ctx.fail(400, "INVALID_BANK", "bank code is required")
  const cleanAmount = parseValidAmount(ctx, amount)
  if (!cleanAmount) return
  const client = getCbeClient(ctx)
  const from = fromAccount || client.accountNumber
  const note = remarks ?? reason ?? ""
  const res = await client.transferExternal(from, targetBank, destination, parseFloat(cleanAmount), note)
  if (res?.status && res.status !== "SUCCESS") return ctx.bizError(res, "External transfer failed")
  return ctx.ok({ message: "External transfer submitted", data: res })
}

export async function handleCbeReceipt(ctx) {
  const txnId = ctx.params[0]
  if (!txnId) return ctx.fail(400, "INVALID_ID", "Transaction ID is required")
  const res = await getCbeClient(ctx).getTransactionReceipt(txnId)
  return ctx.ok({ data: res })
}

export async function handleCbeRaw(ctx) {
  const endpoint = ctx.body.endpoint
  if (!endpoint || typeof endpoint !== "string") {
    return ctx.fail(400, "INVALID_ENDPOINT", "body.endpoint is required (e.g. 'v1/accounts')")
  }
  const { method = "GET", query = null, body = null, twoFactor = true } = ctx.body
  const raw = await getCbeClient(ctx).raw(endpoint, { method, query, body, twoFactor })
  if (raw?.status === "ERROR" || raw?.status === "FAIL") {
    return ctx.bizError(raw, raw?.message || raw?.error || "Raw CBE gateway request failed")
  }
  return ctx.ok({
    code: String(raw?.status || "OK"),
    message: raw?.message || "ok",
    data: raw,
  })
}

export const CBE_ROUTES = [
  { method: "GET",    pattern: /^\/api\/cbe\/session$/,                       auth: "none", scope: "read",                       handler: handleCbeSession },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/pin$/,                   auth: "none",                  allowSignup: true,  handler: handleCbePinLogin },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/otp\/request$/,          auth: "none",                  allowSignup: true,  handler: handleCbeOtpRequest },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/otp\/verify$/,           auth: "none",                                      handler: handleCbeOtpVerify },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/passphrase$/,            auth: "none",                                      handler: handleCbePassphrase },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/refresh$/,               auth: "none",                 handler: handleCbeRefresh },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/device\/probe$/,         auth: "none",                 handler: handleCbeTrustedDeviceProbe },
  { method: "POST",   pattern: /^\/api\/cbe\/session\/logout$/,               auth: "none",                 handler: handleCbeLogout },
  { method: "DELETE", pattern: /^\/api\/cbe\/session$/,                       auth: "none",                 handler: handleCbeLogout },

  { method: "GET",    pattern: /^\/api\/cbe\/accounts$/,                      auth: "cbe-session", scope: "read", handler: handleCbeAccounts },
  { method: "GET",    pattern: /^\/api\/cbe\/accounts\/lookup\/([^/]+)$/,     auth: "none",        scope: "read", handler: handleCbeLookup },
  { method: "POST",   pattern: /^\/api\/cbe\/transfers\/internal$/,           auth: "cbe-session", scope: "send", handler: handleCbeTransferInternal },
  { method: "POST",   pattern: /^\/api\/cbe\/transfers\/external$/,           auth: "cbe-session", scope: "bank", handler: handleCbeTransferExternal },
  { method: "GET",    pattern: /^\/api\/cbe\/receipt\/([^/]+)$/,              auth: "none",                       handler: handleCbeReceipt },
  { method: "POST",   pattern: /^\/api\/cbe\/raw$/,                           auth: "cbe-session", scope: "raw",  handler: handleCbeRaw },
]
