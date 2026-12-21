/**
 * Bergd API: Telebirr Gateway Client
 *
 * Scoped client for the Telebirr Super-App AppCube gateway:
 *   - Session auth (PIN/OTP, token auto-renewal, logout)
 *   - Balance queries (single, multi-wallet)
 *   - Send money (P2P pre-check and transfer)
 *   - Receive money (Request money orders, polling, cancellation)
 *   - Interbank transfers via EthSwitch
 *   - Notification and transaction history
 *   - Raw pass-through gateway requests
 */

import crypto from "node:crypto"
import {
  encryptOAEP,
  encryptPinET,
  encryptField,
  hmacSHA256,
} from "./crypto.js"
import { isSuccessCode, SESSION_EXPIRED_CODES, SESSION_EXPIRED_CODE_SET, SUPPORTED_TELEBIRR_BANKS } from "./helpers.js"
import { uuid4, randomHex64, normalizePhone, formatAmount } from "../../core/utils.js"
import { loadConfig, saveConfig } from "../../core/config.js"
import { decryptStoredPin } from "../../core/vault.js"

export function resolveStableDeviceId(explicitId = null, tCfg = {}, cfg = {}) {
  if (explicitId) return explicitId
  if (tCfg.deviceId) return tCfg.deviceId
  if (cfg.deviceId) return cfg.deviceId
  return crypto.randomBytes(8).toString("hex")
}

const DEFAULT_BASE_URL = "https://www.superapp.ethiomobilemoney.et:38443/appgateway/consumer/appserver/consumer/"

/** Gateway call timeout: configurable for hosted deployments where latency budgets differ. */
const GATEWAY_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.TELEBIRR_TIMEOUT_MS || "", 10)
  return Number.isFinite(n) && n >= 1000 ? n : 30000
})()

export { normalizePhone, formatAmount, isSuccessCode, encryptField, SESSION_EXPIRED_CODES, GATEWAY_TIMEOUT_MS }

// Transaction record parsing (history)

function parseNotificationRecord(d) {
  const cardExecute = d.cardExecute || d.systemExecute || ""
  const orderIdMatch = cardExecute.match(/orderId=([A-Za-z0-9_-]+)/)
  const orderId = orderIdMatch ? orderIdMatch[1] : d.msgId?.split(":")?.[1] || ""

  let fields = []
  if (d.cardShowFields) {
    try {
      const parsed = typeof d.cardShowFields === "string" ? JSON.parse(d.cardShowFields) : d.cardShowFields
      if (Array.isArray(parsed)) fields = parsed
    } catch {}
  }

  let counterparty = ""
  const partyField = fields.find(
    (f) =>
      f.key?.toLowerCase().includes("to") ||
      f.key?.toLowerCase().includes("from") ||
      f.key?.toLowerCase().includes("opposite") ||
      f.key?.toLowerCase().includes("receiver") ||
      f.key?.toLowerCase().includes("sender"),
  )
  if (partyField) counterparty = partyField.value

  let rawAmount = String(d.cardContent || "").trim()
  const titleStr = d.title || d.cardTitle || "Transaction"
  const isIncome = rawAmount.startsWith("+") || /received|income|deposit|cashin|refund/i.test(titleStr)
  if (rawAmount && !rawAmount.startsWith("+") && !rawAmount.startsWith("-")) {
    rawAmount = isIncome ? `+${rawAmount}` : `-${rawAmount}`
  } else if (!rawAmount) {
    rawAmount = ""
  }

  const timestamp = Number(d.timestamp) || Date.now()
  return {
    orderId,
    title: titleStr,
    cardTitle: d.cardTitle || d.title || "Transaction",
    content: d.content || "",
    amount: rawAmount,
    isIncome,
    currency: d.currency || d.unit || "ETB",
    timestamp,
    counterparty: counterparty || (isIncome ? "Incoming" : "Outgoing"),
    fields,
    raw: d,
  }
}

/** Pull the receipt number out of a transfer/checkout response. */
export function extractTxnId(res, fallbackId) {
  if (!res) return { txnId: fallbackId || "", orderRef: fallbackId }
  const c = res.jsonContent || res

  const credentialCode =
    res.transactionCredentialCode ||
    c?.transactionCredentialCode ||
    res.referenceData?.transactionCredentialCode ||
    c?.referenceData?.transactionCredentialCode
  if (credentialCode && String(credentialCode).trim()) {
    const orderRef = res.prepayId || c?.prepayId || res.orderId || c?.orderId || fallbackId
    return { txnId: String(credentialCode).trim(), orderRef: orderRef !== String(credentialCode).trim() ? orderRef : undefined }
  }

  const displayItems = res.displayItems || c?.displayItems
  if (Array.isArray(displayItems)) {
    for (const item of displayItems) {
      if (!item) continue
      const k = String(item.key || "").toLowerCase()
      const l = String(item.label || "").toLowerCase()
      if (
        k.includes("transactioncredentialcode") ||
        k.includes("receiptno") ||
        l.includes("transaction number") ||
        l.includes("transaction no") ||
        l.includes("receipt no")
      ) {
        if (item.value && String(item.value).trim()) {
          const orderRef = res.prepayId || c?.prepayId || res.orderId || c?.orderId || fallbackId
          return { txnId: String(item.value).trim(), orderRef }
        }
      }
    }
  }

  const candidates = [
    res.transactionNo, c?.transactionNo,
    res.receiptNo, c?.receiptNo,
    res.receiptNumber, c?.receiptNumber,
    res.transId, c?.transId,
    res.transactionId, c?.transactionId,
    res.paymentOrderId, c?.paymentOrderId,
    res.tradeNo, c?.tradeNo,
    res.referNumber, c?.referNumber,
    res.referenceNo, c?.referenceNo,
    res.orderNo, c?.orderNo,
    res.outTradeNo, c?.outTradeNo,
  ]
  let txnId = ""
  for (const val of candidates) {
    if (val && typeof val === "string" && val.trim()) {
      const clean = val.trim()
      if (!txnId) txnId = clean
      if (clean.length < 24) {
        txnId = clean
        break
      }
    }
  }
  const orderRef = res.prepayId || c?.prepayId || res.orderId || c?.orderId || fallbackId
  if (!txnId) txnId = orderRef || ""
  return { txnId, orderRef: orderRef && orderRef !== txnId ? orderRef : undefined }
}

// Client

export class TelebirrClient {
  constructor(options = {}) {
    this.baseUrl = options.baseUrl || process.env.TELEBIRR_BASE_URL || DEFAULT_BASE_URL
    this.apkSign = options.apkSign || "ef933412294179f5b1cec957b925424aaf50942e83f657dd2da72a5f6f00abeb"
    this.version = options.version || "1.3.2.066"
    this.platform = options.platform || "android"
    this.isScoped = Boolean(options.isScoped)
    const cfg = loadConfig()
    const tCfg = cfg.providers?.telebirr || {}
    this.language = options.language || cfg.language || "en"
    this.deviceType = options.deviceType || "Pixel 6"
    this.osVersion = options.osVersion || "16"
    this._phone = options.phone !== undefined ? (options.phone ? normalizePhone(options.phone) : "") : (tCfg.phone || cfg.phone || "")
    const stableDevice = resolveStableDeviceId(options.deviceId, tCfg, cfg)
    this._deviceId = stableDevice
    if (!this.isScoped && !tCfg.deviceId && !cfg.deviceId) {
      try { saveConfig({ deviceId: stableDevice }, "telebirr") } catch {}
    }
    this._token = options.token !== undefined ? options.token : (tCfg.token || cfg.token || null)
    this._pin = options.pin || tCfg.pin || cfg.pin || null
    this._callerToken = options.callerToken || null
    this._rawToken = options.rawToken || null
    this._tcVersion = "1.0.0"
    this._isReauthing = false
    this._tokenRenewalIntervalMs = 180_000
    this._bankListCache = new Map() // type -> { expiresAt, list }
  }

  /** Re-apply config values (another process sharing this file may have rotated the token). */
  syncFromConfig() {
    if (this.isScoped) return false
    const cfg = loadConfig()
    const tCfg = cfg.providers?.telebirr || {}
    let changed = false
    if (cfg.language && cfg.language !== this.language) { this.language = cfg.language; changed = true }
    const phone = tCfg.phone || cfg.phone || ""
    if (phone && phone !== this._phone) { this._phone = phone; changed = true }
    const device = tCfg.deviceId || cfg.deviceId || this._deviceId
    if (device && device !== this._deviceId) { this._deviceId = device; changed = true }
    const token = tCfg.token || cfg.token || null
    if (token !== this._token) { this._token = token; changed = true }
    const pin = tCfg.pin || cfg.pin || null
    if (pin && pin !== this._pin) { this._pin = pin; changed = true }
    return changed
  }

  // Session state

  getPhone() { return this._phone }
  setPhone(phone, persist = true) {
    const normalized = normalizePhone(phone)
    const changed = normalized !== this._phone
    this._phone = normalized
    if (persist && changed && !this.isScoped) saveConfig({ phone: this._phone }, "telebirr")
  }
  getDeviceId() { return this._deviceId }
  setDeviceId(deviceId, persist = true) {
    const changed = deviceId !== this._deviceId
    this._deviceId = deviceId
    if (persist && changed && !this.isScoped) saveConfig({ deviceId }, "telebirr")
  }
  getToken() { return this._token }
  setToken(token, persist = true) {
    const next = token || null
    const changed = next !== this._token
    this._token = next
    if (persist && changed && !this.isScoped) saveConfig({ token: next || undefined }, "telebirr")
  }
  hasSession() { return Boolean(this._token) }
  getPin() { return this._pin }
  setPin(pin) {
    if (pin && typeof pin === "string" && pin.trim()) {
      this._pin = pin.trim()
    }
  }

  resolvePin() {
    if (this._pin) return this._pin

    // For scoped caller tokens, resolve strictly from this token's account credentials
    if (this._callerToken) {
      const plainPin = this._callerToken?.account?.pin || this._callerToken?.accounts?.telebirr?.pin
      if (plainPin) return String(plainPin).trim()

      const blob = this._callerToken?.account?.pinEnc || this._callerToken?.accounts?.telebirr?.pinEnc
      if (blob) {
        try {
          const decrypted = decryptStoredPin(blob, this._rawToken)
          if (decrypted) return decrypted
        } catch {}
      }
      return null
    }

    // For server default (unscoped) client, resolve from server telebirr provider config
    const cfg = loadConfig()
    const tCfg = cfg.providers?.telebirr || {}
    const plainPin = tCfg.pin || cfg.pin
    if (plainPin) return String(plainPin).trim()

    const blob = tCfg.pinEnc || cfg.pinEnc
    if (blob) {
      try {
        const decrypted = decryptStoredPin(blob)
        if (decrypted) return decrypted
      } catch {}
    }

    return null
  }

  /**
   * Re-authenticate with Telebirr via PIN login when session token expires,
   * mirroring the official Telebirr mobile app behavior.
   */
  async reauthWithPin(pinOverride = null) {
    if (this._isReauthing) return false
    const pin = pinOverride || this.resolvePin()
    if (!pin) return false
    const phone = this._phone || this.getPhone()
    if (!phone) return false

    this._isReauthing = true
    try {
      const resp = await this.loginPin(phone, pin)
      if (isSuccessCode(resp?.responseCode) && resp.token) {
        this.adoptLogin(phone, resp)
        if (this.isScoped && this._callerToken) {
          try {
            const cfg = loadConfig()
            const tokenRec = (cfg.callerTokens || []).find(
              (t) => t.id === this._callerToken.id || t.hash === this._callerToken.hash
            )
            if (tokenRec) {
              if (tokenRec.account && tokenRec.provider === "telebirr") {
                tokenRec.account.token = resp.token
              }
              if (tokenRec.accounts?.telebirr) {
                tokenRec.accounts.telebirr.token = resp.token
              }
              saveConfig({ callerTokens: cfg.callerTokens })
            }
          } catch {}
        }
        return true
      }
      return false
    } catch {
      return false
    } finally {
      this._isReauthing = false
    }
  }

  /** Ensure tcVersion is fresh (best effort, silently ignored on failure). */
  async init() {
    try {
      const res = await this.configVerify()
      if (res?.newestTermsVersion) this._tcVersion = res.newestTermsVersion
    } catch {}
  }

  configVerify() {
    return this.makeRequest("v1/configVerify", {
      termsVersion: "",
      signKeyVersion: "01",
      pinKeyVersion: "01",
    })
  }

  // Core request

  async makeRequest(endpoint, body = {}, options = {}) {
    const { timeoutMs = GATEWAY_TIMEOUT_MS, _isRetry = false } = options
    const timestamp = body.timestamp || String(Date.now())
    const cleanEndpoint = endpoint.replace(/^\/+/, "")
    const isAuthEndpoint =
      cleanEndpoint.startsWith("v1/login") ||
      cleanEndpoint.startsWith("v1/pin/login") ||
      cleanEndpoint.includes("sendLoginSms") ||
      cleanEndpoint.includes("sendNewDeviceSms") ||
      cleanEndpoint.includes("identityVerifyByOtp") ||
      cleanEndpoint.includes("queryLoginType")

    const payload = {
      version: this.version,
      platform: this.platform,
      deviceId: this._deviceId,
      apkSign: this.apkSign,
      language: this.language,
      messageId: uuid4(),
      timestamp,
      ...(!isAuthEndpoint && this._token ? { token: this._token } : {}),
      ...body,
    }

    if (isAuthEndpoint) {
      delete payload.token
    }

    const jsonStr = JSON.stringify(payload)
    const strB = randomHex64()
    const sign = hmacSHA256(timestamp + strB, jsonStr)
    const authorization = encryptOAEP(strB)

    const url = this.baseUrl.replace(/\/+$/, "") + "/" + cleanEndpoint
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Sign: sign,
        Timestamp: timestamp,
        Authorization: authorization,
        SignKeyVersion: "01",
      },
      body: jsonStr,
      signal: AbortSignal.timeout(timeoutMs),
    })

    let data
    try {
      data = await res.json()
    } catch {
      const e = new Error(`telebirr gateway returned non-JSON response (HTTP ${res.status})`)
      e.status = 502
      e.code = "UPSTREAM_NON_JSON"
      throw e
    }
    if (!res.ok && res.status >= 500) {
      const e = new Error(`telebirr gateway HTTP ${res.status}: ${data?.responseDesc || "server error"}`)
      e.status = 502
      e.code = "UPSTREAM_HTTP_ERROR"
      e.upstream = data
      throw e
    }

    // Auto-reauthenticate with PIN when session expires (mirrors official mobile app).
    // Skip app.token_mismatch so we do not fight an active phone-app session.
    if (!isAuthEndpoint && this.isSessionError(data) && String(data?.responseCode) !== "app.token_mismatch" && !_isRetry) {
      const reauthed = await this.reauthWithPin()
      if (reauthed) {
        return this.makeRequest(endpoint, body, { ...options, _isRetry: true })
      }
    }

    return data
  }

  // ━━━━━━━━━━━━━━━━ Session / Auth ━━━━━━━━━━━━━━━━

  /** Detect expired token so the server can answer 401 instead of a confusing business error. */
  isSessionError(resp) {
    const code = resp?.responseCode
    return code != null && SESSION_EXPIRED_CODE_SET.has(String(code))
  }

  queryLoginType(msisdn) {
    const num = normalizePhone(msisdn)
    return this.makeRequest("v1/queryLoginType", {
      initiatorMsisdn: num,
      encryptMsisdn: encryptField(num),
      osVersion: this.osVersion, deviceType: this.deviceType, openWifi: "", deviceToken: "",
    })
  }

  sendLoginSms(msisdn) {
    return this.makeRequest("v1/sendLoginSms", {
      initiatorMsisdn: normalizePhone(msisdn),
      sequenceId: "",
      captchaValue: "",
    })
  }

  sendNewDeviceSms(msisdn) {
    return this.makeRequest("v1/ethiopia/sendNewDeviceSms", { initiatorMsisdn: normalizePhone(msisdn) })
  }

  identityVerifyByOtp(msisdn, otp) {
    return this.makeRequest("v1/ethiopia/identityVerifyByOtp", {
      otp: String(otp).trim(), initiatorMsisdn: normalizePhone(msisdn),
    })
  }

  async loginOtp(msisdn, otp) {
    const resp = await this.makeRequest("v1/login", {
      initiatorMsisdn: normalizePhone(msisdn), otp: String(otp).trim(),
      osVersion: this.osVersion, deviceType: this.deviceType, tcVersion: this._tcVersion, deviceToken: "",
    })
    this.adoptLogin(msisdn, resp)
    return resp
  }

  async loginPin(msisdn, pin) {
    const num = normalizePhone(msisdn)
    const timestamp = String(Date.now())
    const resp = await this.makeRequest("v1/pin/login", {
      timestamp,
      initiatorMsisdn: num,
      initiatorPin: encryptPinET(String(pin).trim(), timestamp),
      osVersion: this.osVersion,
      deviceType: this.deviceType,
      pinVersion: "01",
      tcVersion: this._tcVersion,
      deviceToken: "",
    })
    this.adoptLogin(num, resp)
    return resp
  }

  /** Persist token/phone to the config file so the session survives restarts. */
  adoptLogin(msisdn, resp) {
    if (!isSuccessCode(resp?.responseCode)) return
    const updates = {}
    if (resp.token) { this._token = resp.token; updates.token = resp.token }
    const num = normalizePhone(msisdn || "")
    if (num) { this._phone = num; updates.phone = num }
    const intervalSec = Number(resp?.tokenRenewalIntervalTime)
    if (Number.isFinite(intervalSec) && intervalSec > 0) {
      this._tokenRenewalIntervalMs = intervalSec * 1000
    }
    updates.lastRenewal = Date.now()
    if (!this.isScoped && Object.keys(updates).length) saveConfig(updates, "telebirr")
  }

  autoLogin() { return this.makeRequest("v1/autoLogin") }
  logout() { return this.makeRequest("v1/logout") }
  tokenRenewal() {
    return this.makeRequest("v1/ethiopia/appTokenRenewal", this._token ? { accessToken: this._token } : {})
  }

  /** Renew + persist (mirrors keeper.ts). Returns the (possibly rotated) session state. */
  async renewSession() {
    const resp = await this.tokenRenewal()
    if (isSuccessCode(resp?.responseCode)) {
      const cfg = loadConfig()
      const newToken = resp?.token || this._token || cfg.providers?.telebirr?.token || (cfg.token ?? null)
      if (newToken) this._token = newToken
      const updates = { lastRenewal: Date.now() }
      if (newToken) updates.token = newToken
      if (!this.isScoped) saveConfig(updates, "telebirr")
    }
    return resp
  }

  // ━━━━━━━━━━━━━━━━ Account ━━━━━━━━━━━━━━━━

  queryBalance() { return this.makeRequest("v1/queryBalance") }
  queryMultiBalance() { return this.makeRequest("v1/queryMultiBalance") }
  getCustomerMsisdn() { return this.makeRequest("v1/ethiopia/getCustomerMsisdn") }

  // ━━━━━━━━━━━━━━━━ Send Money (P2P) ━━━━━━━━━━━━━━━━

  /** Validate the receiver & quote fees (telebirr "recipient check" step). */
  preP2PTransfer(receiver, amount) {
    return this.makeRequest("v1/preP2PTransfer", {
      receiverMsisdn: normalizePhone(receiver),
      amount,
      note: "",
      tradeType: "NativeApp",
    })
  }

  /** Execute the transfer. PIN is RSA-encrypted with the same timestamp as the request. */
  async p2pTransfer(receiver, amount, pin, prepayId) {
    if (pin) this.setPin(pin)
    const doTransfer = () => {
      const timestamp = String(Date.now())
      return this.makeRequest("v1/p2pTransfer", {
        timestamp,
        receiverMsisdn: normalizePhone(receiver),
        amount,
        note: "",
        tradeType: "NativeApp",
        initiatorPin: encryptPinET(String(pin).trim(), timestamp),
        pinVersion: "01",
        ...(prepayId ? { prepayId } : {}),
      })
    }
    let res = await doTransfer()
    if (this.isSessionError(res) && (await this.reauthWithPin(pin))) {
      res = await doTransfer()
    }
    return res
  }

  queryRecentTransfer() { return this.makeRequest("v1/ethiopia/queryRecentTransfer") }

  // ━━━━━━━━━━━━━━━━ Bank Transfer (optional send channel) ━━━━━━━━━━━━━━━━

  getBankConfigList(type = "2") { return this.makeRequest("v1/ethiopia/getBankConfigList", { type }) }

  /**
   * Universal directory of Ethiopian commercial banks supported by Telebirr EthSwitch.
   * Mirrors telebirr-tui's bank selection directory.
   */
  async getBankList(type = "2") {
    const cacheKey = String(type)
    const cached = this._bankListCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.list
    }
    try {
      const res = await this.getBankConfigList(type)
      const list = res?.bankList || res?.bankConfigs || res?.data || []
      if (Array.isArray(list) && list.length > 0) {
        const normalized = list.map((b) => ({
          id: String(b.bankShortCode || b.shortCode || b.bankCode || b.id || "").toLowerCase(),
          name: b.bankName || b.name,
          code: b.bankCode || b.bankShortCode || b.shortCode || b.code,
          shortCode: String(b.bankShortCode || b.shortCode || b.bankCode || "").trim(),
          nameI18n: b.bankNameI18n || null,
          logo: b.logo || null,
          provider: "telebirr",
        }))
        this._bankListCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, list: normalized })
        return normalized
      }
    } catch {}
    return SUPPORTED_TELEBIRR_BANKS.map((b) => ({ ...b, provider: "telebirr" }))
  }

  /**
   * Resolve destination bank identifier (code, name, id) into Telebirr EthSwitch bankShortCode.
   */
  async resolveBankShortCode(bankIdentifier) {
    if (!bankIdentifier) return ""
    const query = String(bankIdentifier).trim().toLowerCase()
    const banks = await this.getBankList().catch(() => SUPPORTED_TELEBIRR_BANKS)

    // Exact match on shortCode, code, id
    const exact = banks.find(
      (b) =>
        String(b.shortCode || "").toLowerCase() === query ||
        String(b.code || "").toLowerCase() === query ||
        String(b.id || "").toLowerCase() === query
    )
    if (exact?.shortCode) return exact.shortCode

    // Name match
    const byName = banks.find(
      (b) =>
        String(b.name || "").toLowerCase().includes(query) ||
        query.includes(String(b.name || "").toLowerCase())
    )
    if (byName?.shortCode) return byName.shortCode

    return String(bankIdentifier).trim()
  }

  async getBankHolderName(bankShortCode, bankCardNumber) {
    const shortCode = await this.resolveBankShortCode(bankShortCode)
    let convId = ""
    for (let i = 0; i < 5; i++) {
      const res = await this.makeRequest("v1/ethiopia/getBankHolderName", {
        bankShortCode: shortCode || bankShortCode,
        bankCardNumber: String(bankCardNumber).trim(),
        origConversationId: convId,
      })
      if (!res) break
      if (res.accountHolderName || res.holderName) {
        return String(res.accountHolderName || res.holderName).trim()
      }
      if (res.polling && res.origConversationId) {
        convId = res.origConversationId
        const delay = (res.pollFreq?.[i] || 1) * 1000
        await new Promise((r) => setTimeout(r, Math.min(delay, 2000)))
      } else {
        break
      }
    }
    return ""
  }

  async preTransferToBank(bankShortCode, accountNo, amount, holderName = "") {
    const shortCode = await this.resolveBankShortCode(bankShortCode)
    const amt = String(Number(amount).toFixed(2))
    let hName = String(holderName || "").trim()
    if (!hName) hName = await this.getBankHolderName(shortCode || bankShortCode, accountNo)
    return this.makeRequest("v1/ethiopia/preTransferToBank", {
      tradeType: "NativeApp",
      amount: amt,
      note: "",
      bankShortCode: shortCode || bankShortCode,
      bankCardAccountNo: String(accountNo).trim(),
      holderName: hName,
      extraPayParams: { holderName: hName },
    })
  }

  async transferToBank(bankShortCode, accountNo, amount, pin, prepayId, holderName = "") {
    if (pin) this.setPin(pin)
    const amt = String(Number(amount).toFixed(2))
    const doTransfer = () => {
      const timestamp = String(Date.now())
      return this.makeRequest("v1/ethiopia/transferToBank", {
        timestamp,
        prepayId,
        tradeType: "NativeApp",
        amount: amt,
        note: "",
        bankShortCode,
        bankCardAccountNo: String(accountNo).trim(),
        holderName: String(holderName || "").trim(),
        extraPayParams: { holderName: String(holderName || "").trim() },
        initiatorPin: encryptPinET(String(pin).trim(), timestamp),
        pinVersion: "01",
      })
    }
    let res = await doTransfer()
    if (this.isSessionError(res) && (await this.reauthWithPin(pin))) {
      res = await doTransfer()
    }
    return res
  }

  getRecentTransferToBank(type = "2") {
    return this.makeRequest("v1/ethiopia/getRecentTransferToBank", { type })
  }

  // ━━━━━━━━━━━━━━━━ History ━━━━━━━━━━━━━━━━

  async queryTransList(page = 1, count = 20, category = "all") {
    const records = []
    const start = (Math.max(1, page) - 1) * count

    const fetchCategory = async (cat) => {
      try {
        const res = await this.makeRequest("v1/queryAppNotificationList", {
          category: cat,
          startNum: start,
          count,
        })
        const list = res?.records || []
        if (Array.isArray(list)) {
          for (const item of list) {
            const d = item?.data || item
            if (d) records.push(parseNotificationRecord(d))
          }
        }
      } catch (e) {
        if (e.code !== "UPSTREAM_NON_JSON" || cat === "1") throw e
      }
    }

    if (category === "all") {
      await Promise.allSettled([fetchCategory("1"), fetchCategory("0"), fetchCategory("3"), fetchCategory("2")])
    } else {
      await fetchCategory(String(category))
    }

    const seen = new Set()
    const unique = []
    for (const r of records) {
      const key = r.orderId ? `order-${r.orderId}` : `${r.timestamp}-${r.amount}-${r.title}`
      if (!seen.has(key)) {
        seen.add(key)
        unique.push(r)
      }
    }
    unique.sort((a, b) => b.timestamp - a.timestamp)
    return unique
  }

  async verifyTransaction(receiptNumber) {
    return this.makeRequest("v1/ethiopia/verifyTransaction", { receiptNumber: String(receiptNumber).trim() })
  }

  async queryTransDetails(transId) {
    const cleanId = String(transId).trim()

    // 1. If it looks like a standard receipt number (e.g. 10-char TB12345678), try public receipt verification
    if (/^[A-Za-z0-9]{8,14}$/.test(cleanId) && cleanId.length <= 14) {
      try {
        const verifyRes = await this.verifyTransaction(cleanId)
        if (verifyRes?.state === "success" || (verifyRes?.amount && isSuccessCode(verifyRes?.responseCode))) {
          return verifyRes
        }
        if (verifyRes?.state === "fail") {
          return verifyRes
        }
      } catch {}
    }

    // 2. Try asyncQueryTransDetails (for async checkout orders)
    try {
      const res = await this.makeRequest("v1/ethiopia/asyncQueryTransDetails", { orderId: cleanId, transId: cleanId })
      const code = res?.responseCode || res?.jsonContent?.responseCode
      const hasDetails = (Array.isArray(res?.tradeDetails) && res.tradeDetails.length > 0) ||
        Boolean(res?.amount || res?.transactionCredentialCode || res?.referenceData || (Array.isArray(res?.displayItems) && res.displayItems.length > 0))

      if (isSuccessCode(code) && hasDetails) {
        return res
      }
    } catch {}

    // 3. Fallback to standard queryTransDetails
    return this.makeRequest("v1/queryTransDetails", { transId: cleanId, orderId: cleanId })
  }

  // ━━━━━━━━━━━━━━━━ Raw gateway pass-through ━━━━━━━━━━━━━━━━

  raw(endpoint, body = {}) {
    if (typeof endpoint !== "string" || !/^v1\b/.test(endpoint) || endpoint.length > 120) {
      const e = new Error("raw endpoint must match /^v1/ and be reasonable in length")
      e.status = 400
      e.code = "BAD_ENDPOINT"
      throw e
    }
    return this.makeRequest(endpoint, body || {})
  }
}

export const api = new TelebirrClient()
