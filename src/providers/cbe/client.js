/**
 * Bergd API: CBE Mobile Banking Client
 *
 * Native Node.js ESM client for Commercial Bank of Ethiopia (CBE) Mobile Banking
 * (com.combanketh.mobilebanking).
 * Direct REST communication with the CBE mobile banking gateway.
 */

import {
  DEFAULT_CBE_API_BASE,
  SUPPORTED_EXTERNAL_BANKS,
  extractCbeReceiptToken,
} from "./helpers.js"
import {
  DEFAULT_CBE_APP_ID,
  DEFAULT_CBE_APP_VERSION,
  buildCbeHeaders,
  generateCbeDeviceId,
} from "./crypto.js"
import { saveConfig } from "../../core/config.js"

export {
  DEFAULT_CBE_API_BASE,
  DEFAULT_CBE_APP_ID,
  DEFAULT_CBE_APP_VERSION,
  SUPPORTED_EXTERNAL_BANKS,
}

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000 // CBE sign-in JWT: expiresIn 1800
const INTERIM_SESSION_TTL_MS = 20 * 60 * 1000 // PIN step: accessTokenExpiresIn 1200
const DEFAULT_CBE_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.CBE_TIMEOUT_MS || process.env.TELEBIRR_TIMEOUT_MS || "", 10)
  return Number.isFinite(n) && n > 0 ? n : 30000
})()
const FAILURE_STATUSES = new Set([
  "ERROR",
  "FAILED",
  "FAILURE",
  "DECLINED",
  "REJECTED",
  "CANCELLED",
  "CANCELED",
])

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
    if (typeof value === "number" && Number.isFinite(value)) return String(value)
  }
  return ""
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string") {
      const parsed = Number(value.replace(/,/g, "").trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

/**
 * Explicit true/false only. A missing 2FA flag must not be read as false or
 * the whole SMS/passphrase step gets skipped.
 */
function explicitBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value
    if (typeof value === "number") return value !== 0
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase()
      if (["true", "1", "yes", "y"].includes(normalized)) return true
      if (["false", "0", "no", "n"].includes(normalized)) return false
    }
  }
  return undefined
}

function toAmountNumber(amount) {
  return typeof amount === "number" ? amount : parseFloat(amount)
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** Copy fields from common nested envelopes to the top level without clobbering. */
function flattenResponse(response) {
  if (!isRecord(response)) return response
  for (const key of ["data", "result", "payload", "body", "response"]) {
    const nested = response[key]
    if (!isRecord(nested)) continue
    for (const [field, value] of Object.entries(nested)) {
      if (!(field in response)) response[field] = value
    }
  }
  return response
}

export class CbeClient {
  constructor(options = {}) {
    this.apiBase = options.apiBase || process.env.CBE_API_BASE || DEFAULT_CBE_API_BASE
    this.appId = options.appId || process.env.CBE_APP_ID || DEFAULT_CBE_APP_ID
    this.appPlatform = "android"
    this.appVersion = options.appVersion || process.env.CBE_APP_VERSION || DEFAULT_CBE_APP_VERSION
    this.deviceModel =
      options.deviceModel || process.env.CBE_DEVICE_MODEL || "Samsung SM-A075F"
    this.deviceId = options.deviceId || process.env.CBE_DEVICE_ID || null
    this.token = options.token ?? process.env.CBE_ACCESS_TOKEN ?? null
    this.tokenIssuedAt = firstNumber(options.tokenIssuedAt) ?? (this.token ? Date.now() : null)
    this.tokenExpiresIn = firstNumber(options.tokenExpiresIn)
    this.twoFactorToken = options.twoFactorToken || null
    this.twoFactorValidTo = options.twoFactorValidTo || null
    this.refreshToken = options.refreshToken || null
    this.refreshTokenIssuedAt = firstNumber(options.refreshTokenIssuedAt)
    this.refreshTokenExpiresIn = firstNumber(options.refreshTokenExpiresIn)
    this.handshakeId = options.handshakeId || null
    this.accountNumber = options.accountNumber || process.env.CBE_ACCOUNT_NUMBER || null
    this.phone = options.phone || process.env.CBE_PHONE || null
    this.fullName = options.fullName || null
    this.customerId = options.customerId || null
    /** Only the server-default client writes auth state back to config. */
    this.persist = options.persist === true

    this._interimIssuedAt = null
    this._interimExpiresInSec = null
    this._issuedToken = null
    this._issuedTokenHeader = null
    this._lastRefreshResponse = null

    // Restore a scoped caller's PIN-step bearer without persisting it as the
    // final session token. The facade passes these when rebuilding a client
    // from a caller record between HTTP requests.
    if (options.interimToken) {
      this.setInterimToken(
        options.interimToken,
        firstNumber(options.interimExpiresIn) ?? INTERIM_SESSION_TTL_MS / 1000,
      )
      const issuedAt = firstNumber(options.interimIssuedAt)
      if (issuedAt) {
        this._interimIssuedAt = issuedAt
        this.tokenIssuedAt = issuedAt
      }
    }
  }

  // ── Session / config ──────────────────────────────────────────────────

  _persist(updates) {
    if (!this.persist) return
    try {
      saveConfig(updates, "cbe")
    } catch {
      // Persistence is best-effort: an in-memory session still works.
    }
  }

  /**
   * Adopt persisted credential fields without writing them back. Used by the
   * facade's periodic config sync.
   */
  applySessionConfig(config = {}) {
    if (!config) return this
    if (Object.prototype.hasOwnProperty.call(config, "accessToken")) {
      const nextToken = config.accessToken || null
      // Never clobber the in-memory PIN interim bearer with an older persisted
      // session token during the config watcher's periodic sync.
      if (this._interimIssuedAt && nextToken !== this.token) {
        // keep the interim token
      } else {
        const changed = nextToken !== this.token
        this.token = nextToken
        if (!nextToken) {
          this.tokenIssuedAt = null
          this.tokenExpiresIn = null
        } else if (changed || config.tokenIssuedAt !== undefined) {
          this.tokenIssuedAt = firstNumber(config.tokenIssuedAt) ?? (changed ? Date.now() : this.tokenIssuedAt)
          this.tokenExpiresIn = firstNumber(config.tokenExpiresIn)
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(config, "twoFactorToken")) {
      this.twoFactorToken = config.twoFactorToken || null
      this.twoFactorValidTo = config.twoFactorValidTo || null
    }
    if (Object.prototype.hasOwnProperty.call(config, "refreshToken")) {
      this.refreshToken = config.refreshToken || null
      this.refreshTokenIssuedAt = firstNumber(config.refreshTokenIssuedAt)
      this.refreshTokenExpiresIn = firstNumber(config.refreshTokenExpiresIn)
    }
    if (config.phone) this.phone = config.phone
    if (config.accountNumber) this.accountNumber = config.accountNumber
    if (config.deviceId) this.deviceId = config.deviceId
    if (config.deviceModel) this.deviceModel = config.deviceModel
    if (config.appId) this.appId = config.appId
    if (config.appVersion) this.appVersion = config.appVersion
    if (config.handshakeId) this.handshakeId = config.handshakeId
    if (config.fullName) this.fullName = config.fullName
    if (config.customerId) this.customerId = config.customerId
    if (config.apiBase) this.apiBase = config.apiBase
    return this
  }

  getToken() {
    return this.token
  }

  getPhone() {
    return this.phone
  }

  setPhone(phone) {
    this.phone = phone || null
    this._persist({ phone: this.phone })
  }

  /**
   * Per-install device identity, generated once and persisted — the gateway's
   * device trust keys on this header, so stable across boots is essential.
   */
  getDeviceId() {
    if (!this.deviceId) {
      this.deviceId = generateCbeDeviceId()
      this._persist({ deviceId: this.deviceId })
    }
    return this.deviceId
  }

  setDeviceId(id) {
    this.deviceId = id || generateCbeDeviceId()
    this._persist({ deviceId: this.deviceId })
  }

  getTwoFactorToken() {
    return this.twoFactorToken
  }

  setTwoFactorToken(token, validTo) {
    this.twoFactorToken = token || null
    this.twoFactorValidTo = validTo || null
    this._persist({
      twoFactorToken: this.twoFactorToken,
      twoFactorValidTo: this.twoFactorValidTo,
    })
  }

  getRefreshToken() {
    return this.refreshToken
  }

  setRefreshToken(token, expiresInSeconds) {
    this.refreshToken = token || null
    if (this.refreshToken) {
      const seconds = firstNumber(expiresInSeconds)
      this.refreshTokenIssuedAt = Date.now()
      this.refreshTokenExpiresIn = seconds && seconds > 0 ? seconds : 1800
    } else {
      this.refreshTokenIssuedAt = null
      this.refreshTokenExpiresIn = null
    }
    this._persist({
      refreshToken: this.refreshToken,
      refreshTokenIssuedAt: this.refreshTokenIssuedAt,
      refreshTokenExpiresIn: this.refreshTokenExpiresIn,
    })
  }

  /** PIN-step interim bearer (20 min). Never persisted until promoted. */
  setInterimToken(token, expiresInSeconds) {
    this.token = token || null
    this._interimIssuedAt = Date.now()
    const seconds = firstNumber(expiresInSeconds)
    this._interimExpiresInSec = seconds && seconds > 0 ? seconds : INTERIM_SESSION_TTL_MS / 1000
    this.tokenIssuedAt = this._interimIssuedAt
    this.tokenExpiresIn = this._interimExpiresInSec
  }

  /**
   * Adopt the interim bearer as the persisted data-session bearer after the
   * 2FA/passphrase chain succeeds. Its real issue time is preserved, exactly
   * like cbe-tui.
   */
  promoteInterimToken() {
    if (!this.token) return null
    const issuedAt = this._interimIssuedAt || this.tokenIssuedAt || Date.now()
    const seconds =
      this._interimExpiresInSec ||
      (this.isInterimToken() ? INTERIM_SESSION_TTL_MS / 1000 : null) ||
      this.tokenExpiresIn ||
      1800
    this.tokenIssuedAt = issuedAt
    this.tokenExpiresIn = seconds
    this._interimIssuedAt = null
    this._interimExpiresInSec = null
    this._persist({
      accessToken: this.token,
      tokenIssuedAt: issuedAt,
      tokenExpiresIn: seconds,
      ...(this.phone ? { phone: this.phone } : {}),
      ...(this.fullName ? { fullName: this.fullName } : {}),
      ...(this.customerId ? { customerId: this.customerId } : {}),
    })
    return this.token
  }

  setToken(token, expiresInSeconds) {
    if (token && token === this.token && this.tokenIssuedAt) {
      this._interimIssuedAt = null
      this._interimExpiresInSec = null
      return this.token
    }
    const adoptingInterim = Boolean(token && token === this.token && this._interimIssuedAt)
    this.token = token || null
    if (this.token) {
      const seconds = firstNumber(expiresInSeconds)
      this.tokenIssuedAt = adoptingInterim ? this._interimIssuedAt : Date.now()
      this.tokenExpiresIn =
        adoptingInterim && this._interimExpiresInSec
          ? this._interimExpiresInSec
          : seconds && seconds > 0
          ? seconds
          : 1800
    } else {
      this.tokenIssuedAt = null
      this.tokenExpiresIn = null
    }
    this._interimIssuedAt = null
    this._interimExpiresInSec = null
    this._persist(
      this.token
        ? {
            accessToken: this.token,
            tokenIssuedAt: this.tokenIssuedAt,
            tokenExpiresIn: this.tokenExpiresIn,
            ...(this.phone ? { phone: this.phone } : {}),
          }
        : {
            accessToken: null,
            tokenIssuedAt: null,
            tokenExpiresIn: null,
          },
    )
    return this.token
  }

  setProfile(fullName, customerId) {
    if (fullName) this.fullName = fullName
    if (customerId) this.customerId = customerId
    this._persist({
      ...(fullName ? { fullName } : {}),
      ...(customerId ? { customerId } : {}),
    })
  }

  setHandshakeId(id) {
    this.handshakeId = id || null
  }

  /**
   * Clear short-lived session/refresh credentials. Device trust is retained by
   * default so the next PIN sign-in can skip SMS OTP, exactly like cbe-tui.
   */
  clearSession({ forgetDevice = false } = {}) {
    this.token = null
    this.tokenIssuedAt = null
    this.tokenExpiresIn = null
    this.refreshToken = null
    this.refreshTokenIssuedAt = null
    this.refreshTokenExpiresIn = null
    this._interimIssuedAt = null
    this._interimExpiresInSec = null
    if (forgetDevice) {
      this.twoFactorToken = null
      this.twoFactorValidTo = null
    }
    this._persist({
      accessToken: null,
      tokenIssuedAt: null,
      tokenExpiresIn: null,
      refreshToken: null,
      refreshTokenIssuedAt: null,
      refreshTokenExpiresIn: null,
      ...(forgetDevice ? { twoFactorToken: null, twoFactorValidTo: null } : {}),
    })
  }

  getTokenIssuedAt() {
    return this.tokenIssuedAt || 0
  }

  sessionAgeMs() {
    if (!this.token) return 0
    return Date.now() - (this.tokenIssuedAt || 0)
  }

  sessionTtlMs() {
    const configured = firstNumber(this.tokenExpiresIn)
    if (configured && configured > 0) return configured * 1000
    // PIN responses are encrypted JWEs (5 dot-separated parts); a real
    // session JWT has 3. Fall back to the short lifetime for an interim one.
    if (this.isInterimToken()) return INTERIM_SESSION_TTL_MS
    return DEFAULT_SESSION_TTL_MS
  }

  isSessionExpired() {
    if (!this.token) return false
    return this.sessionAgeMs() >= this.sessionTtlMs()
  }

  isInterimToken() {
    return Boolean(this.token && this.token.split(".").length === 5)
  }

  /** True while the bearer still belongs to the PIN step and has not been adopted. */
  hasInterimToken() {
    return Boolean(this.token && this._interimIssuedAt)
  }

  setAccountNumber(accountNumber) {
    this.accountNumber = accountNumber || null
    this._persist({ accountNumber: this.accountNumber })
  }

  getIssuedToken() {
    return this._issuedToken
  }

  getIssuedTokenHeader() {
    return this._issuedTokenHeader
  }

  getAuthState() {
    const ttlMs = this.sessionTtlMs()
    const ageMs = this.sessionAgeMs()
    return {
      authenticated: Boolean(this.token),
      phone: this.phone,
      accountNumber: this.accountNumber,
      tokenExpiresIn: this.tokenExpiresIn || Math.round(ttlMs / 1000),
      sessionAgeMs: ageMs,
      sessionExpiresInSec: this.token ? Math.max(0, Math.round((ttlMs - ageMs) / 1000)) : 0,
      sessionExpired: this.isSessionExpired(),
      interim: this.isInterimToken(),
      twoFactorTokenPresent: Boolean(this.twoFactorToken),
      twoFactorValidTo: this.twoFactorValidTo,
      refreshTokenPresent: Boolean(this.refreshToken),
      refreshTokenExpiresIn: this.refreshTokenExpiresIn,
      deviceId: this.getDeviceId(),
      deviceModel: this.deviceModel,
      handshakeId: this.handshakeId,
    }
  }

  // ── Transport ─────────────────────────────────────────────────────────

  headers(includeTwoFactor = true, includeAuth = true) {
    return buildCbeHeaders({
      appId: this.appId,
      appPlatform: this.appPlatform,
      appVersion: this.appVersion,
      deviceModel: this.deviceModel,
      deviceId: this.getDeviceId(),
      token: includeAuth ? this.token : null,
      twoFactorToken: includeTwoFactor ? this.twoFactorToken : null,
      handshakeId: this.handshakeId,
    })
  }

  /**
   * Real HTTP transport against the CBE gateway. Server payloads are passed
   * through untouched and non-2xx answers become typed errors so auth routes
   * can surface the gateway's real reason (bad PIN, lockout, …).
   */
  async _request(
    endpoint,
    { method = "GET", body = null, twoFactor = true, auth = true, timeoutMs = DEFAULT_CBE_TIMEOUT_MS } = {},
  ) {
    const url = endpoint.startsWith("http")
      ? endpoint
      : `${this.apiBase.replace(/\/$/, "")}/${endpoint.replace(/^\//, "")}`

    this._issuedToken = null
    this._issuedTokenHeader = null

    const options = {
      method,
      headers: this.headers(twoFactor, auth),
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (body != null) {
      options.body = typeof body === "string" ? body : JSON.stringify(body)
    }

    let resp
    try {
      resp = await fetch(url, options)
    } catch (err) {
      if (err && (err.name === "TimeoutError" || err.name === "AbortError" || err.code === "UND_ERR_ABORTED")) {
        const safePath = String(endpoint).split("?")[0].replace(/\d{6,}/g, "<id>")
        err.upstreamEndpoint = `${method} ${safePath}`
        err.timeoutMs = timeoutMs
      }
      throw err
    }

    // CBE sometimes issues the session token in a header rather than JSON
    // (the passphrase step can return 200 with only a message).
    for (const name of [
      "authorization",
      "x-auth-token",
      "x-access-token",
      "x-session-token",
      "x-token",
    ]) {
      const value = resp.headers.get(name)
      if (!value) continue
      const candidate = value.replace(/^Bearer\s+/i, "").trim()
      if (!candidate || candidate === this.twoFactorToken) continue
      this._issuedToken = candidate
      this._issuedTokenHeader = name
      break
    }
    if (!this._issuedToken) {
      const cookie = resp.headers.get("set-cookie") || ""
      const match = cookie.match(/(?:access_token|accessToken|token|session)=([^;,\s]+)/i)
      if (match?.[1]) {
        this._issuedToken = decodeURIComponent(match[1])
        this._issuedTokenHeader = "set-cookie"
      }
    }

    const text = await resp.text()
    let data
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      if (!resp.ok) {
        const e = new Error(`CBE gateway returned non-JSON response (HTTP ${resp.status})`)
        e.status = 502
        e.code = "UPSTREAM_NON_JSON"
        e.upstream = { raw: text }
        throw e
      }
      data = { raw: text }
    }
    if (typeof data !== "object" || data === null) data = { raw: data ?? String(text) }
    data.httpStatus = resp.status
    flattenResponse(data)

    if (!resp.ok) {
      data.status = "ERROR"
      const fieldErrors =
        Array.isArray(data.fieldErrors) && data.fieldErrors.length > 0
          ? data.fieldErrors.map((f) => `${f.field}: ${f.message}`).join("; ")
          : ""
      data.reason =
        fieldErrors ||
        data.responseDesc ||
        data.detail ||
        data.title ||
        data.message ||
        (typeof data.error === "string" ? data.error : "") ||
        `http ${resp.status}`

      const e = new Error(`CBE gateway HTTP ${resp.status}: ${data.reason}`)
      e.upstream = data
      if (resp.status >= 500) {
        e.status = 502
        e.code = "UPSTREAM_HTTP_ERROR"
      } else if (resp.status === 401 || resp.status === 403) {
        e.status = resp.status
        e.code = "CBE_AUTH_FAILED"
      } else if (resp.status === 423) {
        e.status = 423
        e.code = "CBE_ACCOUNT_LOCKED"
      } else {
        e.status = resp.status
        e.code = "CBE_REQUEST_REJECTED"
      }
      throw e
    }

    if (data.success === false) {
      data.status = "ERROR"
      data.reason =
        data.reason ||
        data.message ||
        (typeof data.error === "string" ? data.error : "") ||
        "request was not successful"
    } else {
      const businessStatus = typeof data.status === "string" ? data.status.trim() : ""
      const normalized = businessStatus.toUpperCase()
      if (!businessStatus) {
        data.status = "SUCCESS"
      } else if (!FAILURE_STATUSES.has(normalized)) {
        if (normalized !== "SUCCESS") data.businessStatus = businessStatus
        data.status = "SUCCESS"
      }
    }

    return data
  }

  // ── Security & Authentication ─────────────────────────────────────────

  async secureHandshake() {
    const res = await this._request("v1/e2e/secure-handshake", {
      method: "POST",
      twoFactor: false,
    })
    if (res?.handshakeId) {
      this.handshakeId = res.handshakeId
    }
    return res
  }

  /**
   * POST /v1/auth/sign-in/pin — issues the interim bearer (20 min) plus the
   * 30-minute refresh token. The interim token is never persisted as a
   * data-session bearer; the 2FA/passphrase chain promotes it.
   */
  async signInPin(phone, pin) {
    const cleanPhone = phone || this.phone

    const res = await this._request("v1/auth/sign-in/pin", {
      method: "POST",
      body: { phone: cleanPhone, pin },
      twoFactor: false,
    })

    const interimToken = firstString(
      res?.accessToken,
      res?.token,
      res?.data?.accessToken,
      res?.data?.token,
    )
    const expiresIn = firstNumber(
      res?.accessTokenExpiresIn,
      res?.expiresIn,
      res?.data?.accessTokenExpiresIn,
      res?.data?.expiresIn,
    )
    if (interimToken) {
      this.phone = cleanPhone
      this.setInterimToken(interimToken, expiresIn)
    }

    const refreshToken = firstString(
      res?.refreshToken,
      res?.refresh_token,
      res?.data?.refreshToken,
    )
    if (refreshToken) {
      this.setRefreshToken(
        refreshToken,
        firstNumber(
          res?.refreshTokenExpiresIn,
          res?.refreshExpiresIn,
          res?.refreshTokenExpiresInSeconds,
          res?.data?.refreshTokenExpiresIn,
        ),
      )
    }

    const user = res?.user || res?.data?.user
    if (user?.fullName || user?.customerId) {
      this.setProfile(user.fullName, user.customerId)
    }

    return {
      ...res,
      accessToken: interimToken || res?.accessToken || null,
      accessTokenExpiresIn: expiresIn || null,
      interim: Boolean(interimToken),
      tfaRequired: explicitBoolean(
        res?.tfaRequired,
        res?.twoFactorRequired,
        res?.otpRequired,
        res?.requiresOtp,
        res?.requiresTwoFactor,
        res?.mfaRequired,
        res?.data?.tfaRequired,
        res?.data?.twoFactorRequired,
        res?.data?.otpRequired,
      ),
      refreshTokenStored: Boolean(this.refreshToken),
      user: user || null,
    }
  }

  /**
   * POST /v1/auth/two-factor/request-token?deliveryMethod=SMS — the gateway
   * runs this controller on Spring request parameters, so the payload rides in
   * the query string. Bearer must be the interim sign-in token.
   */
  async requestOtp(phone) {
    const cleanPhone = phone || this.phone

    const res = await this._request(
      `v1/auth/two-factor/request-token?deliveryMethod=SMS&phone=${encodeURIComponent(cleanPhone)}`,
      { method: "POST", twoFactor: false },
    )
    const verificationId = firstString(
      res?.verificationId,
      res?.tfaToken,
      res?.tfa_token,
      res?.data?.verificationId,
    )
    return {
      ...res,
      status: res?.status || "SUCCESS",
      verificationId: verificationId || null,
      tfaToken: firstString(res?.tfaToken, res?.tfa_token, verificationId) || null,
      passphraseConfigured: explicitBoolean(
        res?.passphraseConfigured,
        res?.data?.passphraseConfigured,
      ),
    }
  }

  /**
   * POST /v1/auth/two-factor/validate — exchange the SMS code for the opaque
   * 6-month device token. This is NOT a data-session bearer: keep the interim
   * bearer and replay the device token as X-2FA-Token on data calls.
   */
  async verifyOtp(verificationId, otp) {

    const res = await this._request("v1/auth/two-factor/validate", {
      method: "POST",
      body: { verificationId, otp },
      twoFactor: false,
    })

    const deviceToken = firstString(
      res?.token,
      res?.tfaToken,
      res?.twoFactorToken,
      res?.deviceToken,
      res?.data?.token,
      res?.data?.deviceToken,
    )
    const validTo = firstString(res?.validTo, res?.expiresAt, res?.data?.validTo) || null
    if (deviceToken) {
      this.setTwoFactorToken(deviceToken, validTo)
    }

    const sessionToken = firstString(
      res?.accessToken,
      res?.sessionToken,
      res?.jwt,
      res?.data?.accessToken,
      res?.data?.sessionToken,
    )
    // Passphrase verification is required after OTP unless CBE explicitly returns false.
    const passphraseRequired =
      explicitBoolean(
        res?.verifyTokenWithPassphrase,
        res?.data?.verifyTokenWithPassphrase,
        res?.requiresPassphrase,
      ) !== false

    return {
      ...res,
      deviceToken: deviceToken || null,
      token: deviceToken || res?.token || null,
      sessionToken: sessionToken || null,
      passphraseRequired,
      validTo,
    }
  }

  /**
   * POST /v1/auth/two-factor/verify-token-with-passphrase — the "token" is the
   * 6-month device token from /validate, not the verificationId. The interim
   * sign-in token must remain the Bearer; the opaque device token 401s as a
   * bearer before the passphrase is even checked. Both field spellings are
   * sent because the gateway has used `token` and `tfaToken` across steps.
   */
  async verifyPassphrase(token, passphrase) {
    const res = await this._request(
      "v1/auth/two-factor/verify-token-with-passphrase",
      {
        method: "POST",
        body: { token, tfaToken: token, passphrase },
        twoFactor: false,
      },
    )

    if (token) {
      const validTo = firstString(res?.validTo, res?.data?.validTo, this.twoFactorValidTo) || null
      this.setTwoFactorToken(token, validTo)
    }

    const bodyToken = firstString(
      res?.accessToken,
      res?.token,
      res?.sessionToken,
      res?.jwt,
      res?.data?.accessToken,
      res?.data?.sessionToken,
      res?.data?.token,
    )
    // A passphrase response may echo the opaque device token; never use that
    // as the data-session bearer.
    const sessionToken =
      bodyToken && bodyToken !== token ? bodyToken : this.getIssuedToken() || null

    return {
      ...res,
      sessionToken: sessionToken || null,
      issuedTokenHeader: this.getIssuedTokenHeader(),
    }
  }

  /**
   * Read-only known-device probe. A fresh PIN interim bearer plus a still-valid
   * 6-month device token is the official app's "PIN only on this device" path:
   * a 200 from /v1/accounts/mine means OTP and passphrase can be skipped.
   */
  async probeTrustedDevice() {
    if (!this.twoFactorToken) return false
    try {
      const res = await this._request("v1/accounts/mine", { method: "GET" })
      return Number(res?.httpStatus) === 200 && res?.status !== "ERROR"
    } catch {
      return false
    }
  }

  /**
   * POST /v1/auth/refresh-token — exchange the 30-minute refresh token for a
   * new session bearer. Failure is non-fatal; the caller signs out.
   */
  async refreshSession() {
    if (!this.refreshToken) {
      return { status: "ERROR", refreshed: false, reason: "no refresh token held" }
    }

    let res
    try {
      res = await this._request("v1/auth/refresh-token", {
        method: "POST",
        body: { refreshToken: this.refreshToken },
        twoFactor: false,
      })
    } catch (e) {
      // A rejected refresh token is terminal; matching cbe-tui, drop it so the
      // caller knows a fresh PIN sign-in is required. Other failures (timeout,
      // 5xx) are transient and leave the credential in place.
      if (e?.status === 400 || e?.status === 401) this.setRefreshToken(null)
      return {
        status: "ERROR",
        refreshed: false,
        reason: e?.message || "refresh request failed",
        httpStatus: e?.upstream?.httpStatus || null,
        upstream: e?.upstream || null,
      }
    }
    this._lastRefreshResponse = res

    const token = firstString(
      res?.accessToken,
      res?.token,
      res?.sessionToken,
      res?.jwt,
      res?.data?.accessToken,
      res?.data?.sessionToken,
    ) || this.getIssuedToken()
    const refreshed =
      (res?.status === "SUCCESS" || Number(res?.httpStatus) === 200) && Boolean(token)

    if (refreshed) {
      const expiresIn = firstNumber(
        res?.accessTokenExpiresIn,
        res?.expiresIn,
        res?.data?.accessTokenExpiresIn,
        res?.data?.expiresIn,
      )
      this.setToken(token, expiresIn || undefined)

      const nextRefresh = firstString(
        res?.refreshToken,
        res?.refresh_token,
        res?.data?.refreshToken,
      )
      if (nextRefresh) {
        this.setRefreshToken(
          nextRefresh,
          firstNumber(res?.refreshTokenExpiresIn, res?.refreshExpiresIn),
        )
      }
    }

    return {
      ...res,
      status: refreshed ? "SUCCESS" : res?.status || "ERROR",
      refreshed,
      accessToken: refreshed ? token : null,
      reason: refreshed ? res?.reason : res?.reason || res?.message || "refresh rejected",
    }
  }

  // Accounts & Name Resolution

  async lookupAccountInfo(accountNumber) {
    const accStr = String(accountNumber).trim()
    return this._request(`v1/accounts/info/${encodeURIComponent(accStr)}`)
  }

  async lookupExternalAccount(bankCode, accountNumber) {
    const accStr = String(accountNumber).trim()
    return this._request(
      `v1/transfers/external-bank/account-info?bankCode=${encodeURIComponent(bankCode)}&accountNumber=${encodeURIComponent(accStr)}`,
    )
  }

  async getAccounts() {
    return this._request("v1/accounts/mine")
  }

  // Transfers
  //
  // Payloads mirror the app's generated toJson() implementations from
  // libapp.so v6.1.2:
  //   TransferRequest (internal-a2a) -> sourceAccountNumber, destinationAccount,
  //     remarks, amount, additionalData
  //   OtherBank (external-bank)     -> sourceAccountNumber, destinationBankCode,
  //     destinationAccount, remarks, amount (plus nullable response fields)
  // `reason` maps to `remarks`; the real DTOs have no holderName field.

  async transferInternal(fromAccount, toAccount, amount, reason = "") {
    const from = fromAccount || this.accountNumber
    return this._request("v1/transfers/internal-a2a", {
      method: "POST",
      body: {
        sourceAccountNumber: String(from ?? "").trim(),
        destinationAccount: String(toAccount ?? "").trim(),
        remarks: firstString(reason),
        amount: toAmountNumber(amount),
        additionalData: null,
      },
    })
  }

  async transferExternal(fromAccount, bankCode, toAccount, amount, reason = "") {
    const from = fromAccount || this.accountNumber
    return this._request("v1/transfers/external-bank", {
      method: "POST",
      body: {
        sourceAccountNumber: String(from ?? "").trim(),
        destinationBankCode: String(bankCode ?? "").trim(),
        destinationAccount: String(toAccount ?? "").trim(),
        remarks: firstString(reason),
        amount: toAmountNumber(amount),
      },
    })
  }

  // Public Transaction Receipt Verification

  async getTransactionReceipt(txnId) {
    const token = extractCbeReceiptToken(txnId)
    return this._request(`v1/transactions/public/transaction-detail/${encodeURIComponent(token)}`, {
      auth: false,
      twoFactor: false,
    })
  }

  /**
   * Call an arbitrary authenticated CBE mobile gateway `v1/*` endpoint.
   */
  async raw(endpoint, { method = "GET", query = null, body = null, twoFactor = true } = {}) {
    if (typeof endpoint !== "string") {
      const e = new Error("endpoint must be a non-empty string starting with 'v1/'")
      e.status = 400
      e.code = "BAD_ENDPOINT"
      throw e
    }
    const clean = endpoint.trim().replace(/^\/+/, "")
    if (
      !clean ||
      clean.length > 180 ||
      clean.includes("://") ||
      clean.includes("..") ||
      clean.includes("\\") ||
      /[\r\n]/.test(clean) ||
      !/^v1\//.test(clean)
    ) {
      const e = new Error("raw endpoint must match /^v1\\// without scheme or path traversal")
      e.status = 400
      e.code = "BAD_ENDPOINT"
      throw e
    }

    const m = String(method || "GET").trim().toUpperCase()
    if (!["GET", "POST", "PUT", "DELETE", "PATCH"].includes(m)) {
      const e = new Error("raw method must be one of GET, POST, PUT, DELETE, PATCH")
      e.status = 400
      e.code = "BAD_METHOD"
      throw e
    }

    let target = clean
    if (query && typeof query === "object" && !Array.isArray(query)) {
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") params.set(k, String(v))
      }
      const qs = params.toString()
      if (qs) target += (target.includes("?") ? "&" : "?") + qs
    }

    return this._request(target, {
      method: m,
      body: m === "GET" ? null : (body ?? null),
      twoFactor: twoFactor !== false,
    })
  }

  getSupportedBanks() {
    return SUPPORTED_EXTERNAL_BANKS
  }
}
