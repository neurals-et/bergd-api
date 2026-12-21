/**
 * Bergd API: Universal Banking Facade
 *
 * Coordinates multi-provider banking operations across Telebirr and CBE:
 *   - Provider resolution (Header > Query > Body > Smart Recipient > Default)
 *   - Account resolution (Header X-Account > Query > Body)
 *   - Unified data models for balances, quotes, transfers, and bank verifications
 *   - Multi-method money receiving:
 *       1. method = "receipt" (verify by transaction reference / receipt ID)
 *       2. method = "history" (verify by scanning recent incoming transactions)
 *       3. method = "request" (interactive in-app payment request, Telebirr only)
 *   - Client lifecycle and credential synchronization
 */

import { api as telebirrApi, TelebirrClient, extractTxnId } from "../providers/telebirr/client.js"
import { isSuccessCode } from "../providers/telebirr/helpers.js"
import { CbeClient } from "../providers/cbe/client.js"
import {
  isCbeAccount,
  extractCbeAccounts,
  normalizeCbeAccount,
  normalizeCbeLookup,
  extractCbeReceiptToken,
  normalizeCbeReceipt,
} from "../providers/cbe/helpers.js"
import { log } from "./log.js"
import { loadConfig, saveConfig } from "./config.js"
import { normalizePhone, formatAmount, formatFee } from "./utils.js"
import { decryptStoredPin } from "./vault.js"

export function extractNumericAmount(val) {
  if (val == null) return null
  if (typeof val === "number") return Number.isFinite(val) && val > 0 ? val.toFixed(2) : null
  const s = String(val).replace(/,/g, "").trim()
  const match = s.match(/([0-9]+(?:\.[0-9]+)?)/)
  if (!match) return null
  const num = parseFloat(match[1])
  return Number.isFinite(num) && num > 0 ? num.toFixed(2) : null
}

export function matchPayer(actualPayer, expectedPayer) {
  if (!actualPayer || !expectedPayer) return false
  const actual = String(actualPayer).trim().toLowerCase()
  const expected = String(expectedPayer).trim().toLowerCase()

  if (actual === expected) return true

  // 1. Account / Phone number check
  const expectedDigits = expected.replace(/\D/g, "")
  if (expectedDigits.length >= 8) {
    if (expectedDigits.length >= 10 && expectedDigits.startsWith("1000")) {
      const accPrefix = expectedDigits.slice(0, 9)
      const accSuffix = expectedDigits.slice(-4)
      if (actual.includes(expectedDigits) || (actual.includes(accPrefix) && actual.includes(accSuffix))) {
        return true
      }
      // CBE receipts mask middle digits (e.g. "1000*****1387" or "1*********387").
      for (const match of actual.matchAll(/(\d{1,6})[*•x._-]{2,}(\d{3,6})/g)) {
        const [, pre, suf] = match
        if (
          pre.length + suf.length < expectedDigits.length &&
          expectedDigits.startsWith(pre) &&
          expectedDigits.endsWith(suf)
        ) {
          return true
        }
      }
    }

    let normalized = expectedDigits
    if (normalized.startsWith("0")) normalized = "251" + normalized.slice(1)
    else if (!normalized.startsWith("251") && normalized.length === 9) normalized = "251" + normalized

    const prefix8 = normalized.slice(0, 8)
    const suffix4 = normalized.slice(-4)
    if (actual.includes(prefix8) || (actual.includes(prefix8.slice(0, 7)) && actual.includes(suffix4))) {
      return true
    }
    const localPrefix = "0" + normalized.slice(3, 8)
    if (actual.includes(localPrefix)) {
      return true
    }
  }

  // 2. Name matching: substring and token checks
  if (actual.includes(expected) || expected.includes(actual)) {
    return true
  }

  const expectedWords = expected
    .split(/[\s,/\-_*]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)
  const actualWords = actual
    .split(/[\s,/\-_*]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)

  for (const ew of expectedWords) {
    if (/^\d+$/.test(ew)) continue
    for (const aw of actualWords) {
      if (/^\d+$/.test(aw)) continue
      if (aw === ew || (aw.length >= 4 && ew.length >= 4 && (aw.includes(ew) || ew.includes(aw)))) {
        return true
      }
    }
  }

  return false
}

function applyDetailItem(state, rawName, rawVal) {
  const name = String(rawName || "").toLowerCase().trim()
  const val = String(rawVal || "").trim()
  if (!val) return
  if (!state.rawAmount && (name.includes("amount") || name.includes("total") || name.includes("price"))) {
    state.rawAmount = val
  }
  if (!state.payer && (name.includes("from") || name.includes("payer") || name.includes("sender") || name.includes("initiator"))) {
    state.payer = val
  }
  if (!state.payee && (name.includes(" to") || name.includes("to:") || name.includes("payee") || name.includes("receiver") || name.includes("recipient"))) {
    state.payee = val
  }
  if (!state.ref && (name.includes("number") || name.includes("receipt") || name.includes("credential") || name.includes("order no") || name.includes("trans id") || name.includes("transid"))) {
    state.ref = val
  }
  if (!state.status && (name.includes("status") || name.includes("state"))) {
    state.status = val
  }
  if (!state.timestamp && (name.includes("time") || name.includes("date"))) {
    state.timestamp = val
  }
}

function evaluateReceiptMatches({ actualAmount, expectedAmt, actualPayer, expectedPayer, actualPayee, expectedPayee }) {
  const amountMatch = expectedAmt == null ? true : Boolean(actualAmount != null && actualAmount === expectedAmt)
  const payerMatch = expectedPayer == null ? true : Boolean(actualPayer && matchPayer(actualPayer, expectedPayer))
  const payeeMatch = (expectedPayee == null || actualPayee == null) ? true : Boolean(matchPayer(actualPayee, expectedPayee))
  return { amountMatch, payerMatch, payeeMatch }
}

function resolveTelebirrPin(pin, callerToken = null, rawToken = null) {
  if (pin) return pin
  const blob = callerToken
    ? (callerToken.account?.pinEnc || callerToken.accounts?.telebirr?.pinEnc)
    : (() => {
        const cfg = loadConfig()
        return cfg.providers?.telebirr?.pinEnc || cfg.pinEnc
      })()
  if (!blob) return null
  try {
    return decryptStoredPin(blob, rawToken)
  } catch {
    return null
  }
}

function normalizeTelebirrBank(b) {
  return {
    id: b.id || b.shortCode || b.code,
    name: b.name,
    code: b.code || b.shortCode,
    shortCode: b.shortCode || b.code,
    provider: "telebirr",
  }
}

export function parseTelebirrTransDetails(details) {
  if (!details) return null
  const d = details.jsonContent || details

  const state = {
    rawAmount: d.amount || d.amountDisplay || d.totalAmount || d.referenceData?.amount || null,
    payer: d.oppositePhone || d.oppositeName || d.payer || d.sender || d.initiatorMsisdn || null,
    payee: d.receiverPhone || d.receiverName || d.payee || d.recipient || null,
    ref: d.transactionCredentialCode || d.receiptNo || d.transId || d.orderId || null,
    status: d.tradeStatus || d.status || d.tradeStatusDesc || null,
    timestamp: d.transTime || d.paymentTime || d.timestamp || null,
  }

  const tradeDetails = Array.isArray(d.tradeDetails) ? d.tradeDetails : []
  for (const item of tradeDetails) {
    if (!item) continue
    applyDetailItem(state, item.fieldName || item.key || item.name || item.label, item.fieldValue || item.value)
  }

  const displayItems = Array.isArray(d.displayItems) ? d.displayItems : []
  for (const item of displayItems) {
    if (!item) continue
    applyDetailItem(state, item.label || item.key, item.value)
  }

  const isFailed = d.state === "fail" || /fail/i.test(String(d.state || "")) || d.responseCode === "60700167"
  const amount = isFailed ? null : extractNumericAmount(state.rawAmount)
  const hasContent = !isFailed && Boolean(amount || state.payer || (state.ref && state.ref !== details.orderId) || tradeDetails.length > 0 || displayItems.length > 0)
  return {
    amount,
    payer: state.payer,
    payee: state.payee,
    ref: state.ref,
    status: isFailed ? "FAILED" : (state.status || d.state),
    timestamp: state.timestamp,
    hasContent,
    isFailed,
  }
}

export class BankingFacade {
  constructor() {
    this.telebirr = telebirrApi
    this.cbe = new CbeClient({ persist: true })
    this.syncClients()
  }

  /** Sync clients with current config and environment. */
  syncClients() {
    const cfg = loadConfig()

    // Sync Telebirr
    const tCfg = cfg.providers?.telebirr || {}
    const tToken = tCfg.token || cfg.token || null
    if (tToken) this.telebirr.setToken(tToken, false)
    const tPhone = tCfg.phone || cfg.phone || null
    if (tPhone) this.telebirr.setPhone(tPhone, false)
    const tDevice = tCfg.deviceId || cfg.deviceId || null
    if (tDevice) this.telebirr.setDeviceId(tDevice, false)

    // Sync CBE. applySessionConfig preserves a live PIN interim token and does
    // not rewrite config, so the 10-second watcher cannot reset issue times.
    const cCfg = cfg.providers?.cbe || {}
    this.cbe.applySessionConfig(cCfg)
  }

  /**
   * Resolve Telebirr client instance scoped to the caller's tied account credentials if present,
   * otherwise falling back to the server default client.
   */
  getTelebirrClient(callerToken = null, rawToken = null) {
    if (callerToken) {
      let creds = null
      if (callerToken.provider === "telebirr" && callerToken.account) {
        creds = callerToken.account
      } else if (callerToken.accounts?.telebirr) {
        creds = callerToken.accounts.telebirr
      }
      if (!creds?.token) {
        const e = new Error("Caller token is not linked to a Telebirr account")
        e.code = "ACCOUNT_NOT_LINKED"
        e.status = 401
        throw e
      }
      let pin = null
      if (creds.pinEnc) {
        try { pin = decryptStoredPin(creds.pinEnc, rawToken) } catch {}
      }
      return new TelebirrClient({
        phone: creds.phone,
        deviceId: creds.deviceId || this.telebirr.getDeviceId(),
        token: creds.token,
        pin,
        callerToken,
        rawToken,
        isScoped: true,
      })
    }
    return this.telebirr
  }

  /**
   * Resolve CBE client instance scoped to the caller's tied account credentials if present,
   * otherwise falling back to the server default client.
   */
  getCbeClient(callerToken = null) {
    if (callerToken) {
      let creds = null
      if (callerToken.provider === "cbe" && callerToken.account) {
        creds = callerToken.account
      } else if (callerToken.accounts?.cbe) {
        creds = callerToken.accounts.cbe
      }
      const token = creds?.accessToken || creds?.token
      if (!token) {
        const e = new Error("Caller token is not linked to a CBE account")
        e.code = "ACCOUNT_NOT_LINKED"
        e.status = 401
        throw e
      }
      const client = new CbeClient({
        apiBase: creds.apiBase || this.cbe.apiBase,
        appId: creds.appId || this.cbe.appId,
        appVersion: creds.appVersion || this.cbe.appVersion,
        deviceModel: creds.deviceModel || this.cbe.deviceModel,
        // Device trust is scoped to this caller; fall back to the server's
        // stable install id when an older binding has none.
        deviceId: creds.deviceId || this.cbe.getDeviceId(),
        token,
        tokenIssuedAt: creds.tokenIssuedAt,
        tokenExpiresIn: creds.tokenExpiresIn,
        twoFactorToken: creds.twoFactorToken || null,
        twoFactorValidTo: creds.twoFactorValidTo || null,
        refreshToken: creds.refreshToken || null,
        refreshTokenIssuedAt: creds.refreshTokenIssuedAt,
        refreshTokenExpiresIn: creds.refreshTokenExpiresIn,
        phone: creds.phone || null,
        accountNumber: creds.accountNumber || null,
        handshakeId: creds.handshakeId || null,
        fullName: creds.fullName || null,
        customerId: creds.customerId || null,
      })
      return client
    }
    return this.cbe
  }

  /**
   * Determine target provider based on priority:
   * 1. Header (X-Provider)
   * 2. Query param (?provider=...)
   * 3. Body param (body.provider)
   * 4. Smart recipient detection:
   *    - 13-digit standard account (^1000\d{9}$) -> "cbe"
   *    - Ethiopian phone number (09..., 07..., 2519...) -> "telebirr"
   * 5. Configured default provider (defaults to "telebirr")
   */
  resolveProvider({ header = null, query = null, body = null } = {}) {
    // 1. Explicit Header
    if (header) {
      const h = String(header).trim().toLowerCase()
      if (h === "cbe" || h === "telebirr" || h === "all") return h
    }

    // 2. Query parameter
    if (query) {
      const q = String(query).trim().toLowerCase()
      if (q === "cbe" || q === "telebirr" || q === "all") return q
    }

    // 3. Body parameter
    if (body?.provider) {
      const b = String(body.provider).trim().toLowerCase()
      if (b === "cbe" || b === "telebirr" || b === "all") return b
    }

    // 4. Smart transaction reference detection
    const ref = body?.txnId || body?.transId || body?.reference || body?.receiptNumber || body?.orderId
    if (ref) {
      const s = String(ref).trim()
      if (/^FT|^ET|^CBE|^v\d+-|mbreciept\.cbe\.com\.et/i.test(s)) return "cbe"
      if (/^HS|^RM|^PO/i.test(s)) return "telebirr"
    }

    // 5. Smart recipient / account detection
    const dest = body?.to || body?.toAccount || body?.account || body?.accountNumber || body?.accountNo || body?.receiver
    if (dest) {
      if (isCbeAccount(dest)) return "cbe"
      const phoneNorm = normalizePhone(dest)
      if (phoneNorm.length === 12 && phoneNorm.startsWith("251")) {
        return "telebirr"
      }
    }

    // 6. Default provider
    const cfg = loadConfig()
    return (cfg.defaultProvider || "telebirr").toLowerCase()
  }

  /**
   * Determine source account based on priority:
   * 1. Header (X-Account, X-Provider-Account)
   * 2. Query param (?account=...)
   * 3. Body param (body.account, body.fromAccount, body.from)
   */
  resolveAccount({ header = null, query = null, body = null } = {}) {
    if (header) {
      const h = String(header).trim()
      if (h) return h
    }
    if (query) {
      const q = String(query).trim()
      if (q) return q
    }
    if (body) {
      const acc = body.account || body.fromAccount || body.from
      if (acc) return String(acc).trim()
    }
    return null
  }

  // Unified Operations

  /**
   * Universal Balance Query
   * Supports provider = "cbe" | "telebirr" | "all"
   * In 1-Token = 1-Account model, uses callerToken's bound provider and credentials.
   */
  async getBalance({ provider = null, account = null, callerToken = null, rawToken = null, _skipSync = false } = {}) {
    if (!_skipSync) this.syncClients()
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = (tokenProvider || provider || "telebirr").toLowerCase()

    if (p === "all" && !callerToken) {
      const results = await Promise.allSettled([
        this.getBalance({ provider: "telebirr", account, _skipSync: true }),
        this.getBalance({ provider: "cbe", account, _skipSync: true }),
      ])
      const accounts = []
      let totalBalance = 0
      let availableBalance = 0

      if (results[0].status === "fulfilled" && results[0].value.accounts) {
        for (const acc of results[0].value.accounts) {
          accounts.push(acc)
          totalBalance += acc.balance || 0
          availableBalance += acc.available || 0
        }
      }
      if (results[1].status === "fulfilled" && results[1].value.accounts) {
        for (const acc of results[1].value.accounts) {
          accounts.push(acc)
          totalBalance += acc.balance || 0
          availableBalance += acc.available || 0
        }
      }

      return {
        provider: "all",
        totalBalance: Number(totalBalance.toFixed(2)),
        availableBalance: Number(availableBalance.toFixed(2)),
        currency: "ETB",
        accounts,
      }
    }

    if (p === "cbe") {
      const client = this.getCbeClient(callerToken)
      const resp = await client.getAccounts()
      const rawAccounts = extractCbeAccounts(resp)
      if (rawAccounts.length === 0 && resp && typeof resp === "object" && !Array.isArray(resp)) {
        const keys = Object.keys(resp).filter((k) => k !== "httpStatus")
        if (keys.length > 0) {
          log.warn(`CBE /v1/accounts/mine returned no recognized account list (keys: ${keys.join(", ")})`)
        }
      }
      let total = 0
      let available = 0
      const accounts = rawAccounts.map((a) => {
        const normalized = normalizeCbeAccount(a)
        total += normalized.balance
        available += normalized.available
        return normalized
      })
      const primaryAccount = account || client.accountNumber || accounts[0]?.accountId || null
      return {
        provider: "cbe",
        account: primaryAccount,
        totalBalance: Number(total.toFixed(2)),
        availableBalance: Number(available.toFixed(2)),
        currency: accounts[0]?.currency || "ETB",
        accounts,
      }
    }

    // Telebirr
    const client = this.getTelebirrClient(callerToken, rawToken)
    const resp = await client.queryBalance()
    const bal = Number(resp?.balance || resp?.availableBalance || 0)
    const avail = Number(resp?.availableBalance || resp?.balance || 0)
    const phone = account ? normalizePhone(account) : (client.getPhone() || "wallet")
    return {
      provider: "telebirr",
      account: phone,
      totalBalance: bal,
      availableBalance: avail,
      currency: resp?.currency || "ETB",
      accounts: [
        {
          provider: "telebirr",
          accountId: phone,
          accountType: "WALLET",
          accountName: `Telebirr (${phone})`,
          balance: bal,
          available: avail,
          currency: resp?.currency || "ETB",
          status: "ACTIVE",
        },
      ],
      upstream: resp,
    }
  }

  /**
   * Universal Recipient Name Lookup & Transfer Quote
   */
  async quoteRecipient({ to, amount, bankCode = null, provider = null, account = null, callerToken = null, rawToken = null, pin = null } = {}) {
    this.syncClients()
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = tokenProvider || provider || this.resolveProvider({ body: { to, bankCode } })

    if (p === "cbe") {
      const client = this.getCbeClient(callerToken)
      const sourceAccount = account || client.accountNumber || null
      if (bankCode) {
        const info = await client.lookupExternalAccount(bankCode, to)
        const parsed = normalizeCbeLookup(info)
        const parsedFee = 5.0
        const total = amount ? (parseFloat(formatAmount(amount)) + parsedFee).toFixed(2) : null
        return {
          provider: "cbe",
          account: sourceAccount,
          to,
          recipientName: parsed.holderName || "External Recipient",
          category: "EXTERNAL_BANK",
          amount: amount ? formatAmount(amount) : null,
          fee: "5.00",
          total,
          currency: parsed.currency,
          bankCode,
          transferType: "EXTERNAL_BANK",
          prepayId: null,
        }
      }
      const info = await client.lookupAccountInfo(to)
      const parsed = normalizeCbeLookup(info)
      return {
        provider: "cbe",
        account: sourceAccount,
        to,
        recipientName: parsed.holderName || "CBE Recipient",
        category: parsed.category,
        amount: amount ? formatAmount(amount) : null,
        fee: "0.00",
        total: amount ? formatAmount(amount) : null,
        currency: parsed.currency,
        bankCode: null,
        transferType: "INTERNAL_A2A",
        prepayId: null,
      }
    }

    // Telebirr quote
    const client = this.getTelebirrClient(callerToken, rawToken)
    const effectivePin = resolveTelebirrPin(pin, callerToken, rawToken)
    if (effectivePin) client.setPin(effectivePin)

    const phone = account ? normalizePhone(account) : (client.getPhone() || "wallet")
    if (bankCode) {
      const shortCode = await client.resolveBankShortCode(bankCode)
      const holderName = (await client.getBankHolderName(shortCode, to)) || "Bank Account Holder"
      const formattedAmount = amount ? formatAmount(amount) : "1.00"
      let pre = null
      try {
        pre = await client.preTransferToBank(shortCode, to, formattedAmount, holderName)
      } catch {}

      const feeVal = pre?.feeAmount || pre?.fee || "0.00"
      const fee = formatFee(feeVal)
      const total = pre?.actualAmount
        ? formatAmount(pre.actualAmount)
        : (parseFloat(formattedAmount) + parseFloat(fee)).toFixed(2)
      return {
        provider: "telebirr",
        account: phone,
        to,
        recipientName: holderName || pre?.holderName || pre?.oppositeName || "Bank Account Holder",
        category: "EXTERNAL_BANK",
        amount: formattedAmount,
        fee,
        total,
        currency: "ETB",
        bankCode: shortCode || bankCode,
        transferType: "EXTERNAL_BANK",
        prepayId: pre?.prepayId || null,
      }
    }

    const cleanPhone = normalizePhone(to)
    const formattedAmount = amount ? formatAmount(amount) : "1.00"
    const pre = await client.preP2PTransfer(cleanPhone, formattedAmount)
    if (!isSuccessCode(pre?.responseCode)) {
      const err = new Error(pre?.responseDesc || "Telebirr recipient quote failed")
      err.code = pre?.responseCode || "QUOTE_FAILED"
      err.status = client.isSessionError(pre) ? 401 : 400
      err.upstream = pre
      throw err
    }
    if (pre && typeof pre === "object" && !pre.needShowOd) {
      delete pre.openODMsg
      delete pre.singleODMsg
    }
    const feeVal = pre?.feeAmount || pre?.fee || "0.00"
    const totalVal = pre?.actualAmount
      ? formatAmount(pre.actualAmount)
      : formatAmount(parseFloat(formattedAmount) + (parseFloat(feeVal) || 0))
    return {
      provider: "telebirr",
      account: phone,
      to: cleanPhone,
      recipientName: pre?.oppositeName || pre?.receiverName || cleanPhone,
      category: "WALLET",
      amount: formattedAmount,
      fee: formatFee(feeVal),
      total: totalVal,
      currency: "ETB",
      bankCode: null,
      transferType: "P2P",
      prepayId: pre?.prepayId || null,
    }
  }

  /**
   * Universal Send Money
   */
  async sendMoney({
    from = null,
    to,
    amount,
    pin = null,
    bankCode = null,
    note = "",
    holderName = "",
    prepayId = null,
    provider = null,
    account = null,
    callerToken = null,
    rawToken = null,
  } = {}) {
    this.syncClients()
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = tokenProvider || provider || this.resolveProvider({ body: { to, bankCode } })
    const formattedAmt = formatAmount(amount)

    if (p === "cbe") {
      const client = this.getCbeClient(callerToken)
      const sourceAccount = from || account || client.accountNumber
      if (bankCode) {
        const tx = await client.transferExternal(sourceAccount, bankCode, to, parseFloat(formattedAmt), note)
        if (tx?.status && tx.status !== "SUCCESS") {
          const err = new Error(tx.message || tx.error || "External bank transfer failed")
          err.status = 400
          err.code = tx?.code || "TRANSFER_FAILED"
          err.upstream = tx
          throw err
        }
        const fee = tx.fee ? formatFee(tx.fee) : "5.00"
        const total = (parseFloat(formattedAmt) + parseFloat(fee)).toFixed(2)
        return {
          provider: "cbe",
          txnId: tx.transactionId || tx.referenceNumber || tx.txnId || "",
          orderRef: tx.transactionId || tx.referenceNumber || null,
          from: tx.fromAccount || sourceAccount,
          to,
          amount: formattedAmt,
          fee,
          total,
          currency: tx.currency || "ETB",
          bank: bankCode,
          transferType: "EXTERNAL_BANK",
          status: "completed",
          timestamp: tx.timestamp || new Date().toISOString(),
        }
      }

      const tx = await client.transferInternal(sourceAccount, to, parseFloat(formattedAmt), note)
      if (tx?.status && tx.status !== "SUCCESS") {
        const err = new Error(tx.message || tx.error || "Internal transfer failed")
        err.status = 400
        err.code = tx?.code || "TRANSFER_FAILED"
        err.upstream = tx
        throw err
      }
      return {
        provider: "cbe",
        txnId: tx.transactionId || tx.referenceNumber || tx.txnId || "",
        orderRef: tx.transactionId || tx.referenceNumber || null,
        from: tx.fromAccount || sourceAccount,
        to,
        amount: formattedAmt,
        fee: "0.00",
        total: formattedAmt,
        currency: tx.currency || "ETB",
        bank: null,
        transferType: "INTERNAL_A2A",
        status: "completed",
        timestamp: tx.timestamp || new Date().toISOString(),
      }
    }

    // Telebirr
    const client = this.getTelebirrClient(callerToken, rawToken)
    const sourcePhone = from || account || client.getPhone() || "wallet"
    const cleanPhone = normalizePhone(to)

    const effectivePin = resolveTelebirrPin(pin, callerToken, rawToken)

    if (bankCode) {
      const shortCode = await client.resolveBankShortCode(bankCode)
      let effectivePrepayId = prepayId
      let resolvedHolderName = holderName || ""
      let pre = null
      if (!effectivePrepayId) {
        resolvedHolderName = resolvedHolderName || (await client.getBankHolderName(shortCode || bankCode, to))
        pre = await client.preTransferToBank(shortCode || bankCode, to, formattedAmt, resolvedHolderName)
        if (!isSuccessCode(pre?.responseCode)) {
          const err = new Error(pre?.responseDesc || "Bank transfer pre-check failed")
          err.status = client.isSessionError(pre) ? 401 : 400
          err.upstream = pre
          err.code = pre?.responseCode || "PRE_CHECK_FAILED"
          throw err
        }
        effectivePrepayId = pre?.prepayId || null
        resolvedHolderName = resolvedHolderName || pre?.holderName || ""
      }
      const res = await client.transferToBank(shortCode || bankCode, to, formattedAmt, effectivePin, effectivePrepayId, resolvedHolderName)
      if (!isSuccessCode(res?.responseCode)) {
        const err = new Error(res?.responseDesc || "Bank transfer failed")
        err.status = client.isSessionError(res) ? 401 : 400
        err.upstream = res
        err.code = res?.responseCode || "TRANSFER_FAILED"
        throw err
      }
      const { txnId, orderRef } = extractTxnId(res, effectivePrepayId)
      const feeVal = pre?.feeAmount || res?.feeAmount || pre?.fee || res?.fee || "0.00"
      const fee = formatFee(feeVal)
      const total = res?.actualAmount
        ? formatAmount(res.actualAmount)
        : pre?.actualAmount
        ? formatAmount(pre.actualAmount)
        : (parseFloat(formattedAmt) + parseFloat(fee)).toFixed(2)
      const ts = res.serverTimestamp ? new Date(Number(res.serverTimestamp)).toISOString() : new Date().toISOString()
      return {
        provider: "telebirr",
        txnId,
        orderRef,
        from: sourcePhone,
        to,
        amount: formattedAmt,
        fee,
        total,
        currency: "ETB",
        bank: shortCode || bankCode,
        transferType: "EXTERNAL_BANK",
        status: "completed",
        timestamp: ts,
      }
    }

    let effectivePrepayId = prepayId
    let pre = null
    if (!effectivePrepayId) {
      pre = await client.preP2PTransfer(cleanPhone, formattedAmt)
      if (pre && typeof pre === "object" && !pre.needShowOd) {
        delete pre.openODMsg
        delete pre.singleODMsg
      }
      if (!isSuccessCode(pre?.responseCode)) {
        const err = new Error(pre?.responseDesc || "P2P transfer pre-check failed")
        err.status = client.isSessionError(pre) ? 401 : 400
        err.upstream = pre
        err.code = pre?.responseCode || "PRE_CHECK_FAILED"
        throw err
      }
      effectivePrepayId = pre?.prepayId || null
    }

    const res = await client.p2pTransfer(cleanPhone, formattedAmt, effectivePin, effectivePrepayId)
    if (res && typeof res === "object" && !res.needShowOd) {
      delete res.openODMsg
      delete res.singleODMsg
    }
    if (!isSuccessCode(res?.responseCode)) {
      const err = new Error(res?.responseDesc || "P2P transfer failed")
      err.status = client.isSessionError(res) ? 401 : 400
      err.upstream = res
      err.code = res?.responseCode || "TRANSFER_FAILED"
      throw err
    }

    const { txnId, orderRef } = extractTxnId(res, effectivePrepayId)
    const feeVal = pre?.feeAmount || pre?.fee || res?.feeAmount || res?.fee || "0.00"
    const fee = formatFee(feeVal)
    const totalVal = res?.actualAmount
      ? formatAmount(res.actualAmount)
      : pre?.actualAmount
      ? formatAmount(pre.actualAmount)
      : (parseFloat(formattedAmt) + parseFloat(fee)).toFixed(2)
    const ts = res.serverTimestamp ? new Date(Number(res.serverTimestamp)).toISOString() : new Date().toISOString()
    return {
      provider: "telebirr",
      txnId,
      orderRef,
      from: sourcePhone,
      to: cleanPhone,
      amount: formattedAmt,
      fee,
      total: totalVal,
      currency: "ETB",
      bank: null,
      transferType: "P2P",
      status: "completed",
      timestamp: ts,
    }
  }

  // Receive & Verify Money

  /**
   * Method 1: Verify payment by receipt / transaction ID (Telebirr & CBE)
   */
  async verifyPaymentByReceipt({
    txnId,
    amount = null,
    from = null,
    payer = null,
    payerName = null,
    to = null,
    receiver = null,
    payee = null,
    destinationAccount = null,
    destination = null,
    provider = null,
    callerToken = null,
    rawToken = null,
  } = {}) {
    this.syncClients()
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = tokenProvider || provider || this.resolveProvider({ body: { txnId } })
    const expectedAmt = amount != null && String(amount).trim() !== ""
      ? (typeof amount === "number" || /^\s*-/.test(String(amount))
          ? formatAmount(amount)
          : (extractNumericAmount(amount) || formatAmount(amount)))
      : null
    const expectedPayer = (payerName || from || payer || "").trim() || null

    // Resolve expected receiver / destination account from request or bound caller token account
    const explicitDestination = (to || receiver || payee || destinationAccount || destination || "").trim() || null
    const tokenDestination = p === "cbe"
      ? (callerToken?.account?.accountNumber || null)
      : (callerToken?.account?.phone || callerToken?.phone || null)
    const expectedPayee = explicitDestination || tokenDestination || null

    if (p === "cbe") {
      const client = this.getCbeClient(callerToken)
      const token = extractCbeReceiptToken(txnId)
      const receipt = await client.getTransactionReceipt(token)
      const parsed = normalizeCbeReceipt(receipt, token)
      const actualAmount = parsed.amount
      const actualPayer = parsed.payer
      const actualPayee = parsed.payee

      let { amountMatch, payerMatch, payeeMatch } = evaluateReceiptMatches({
        actualAmount,
        expectedAmt,
        actualPayer,
        expectedPayer,
        actualPayee,
        expectedPayee,
      })
      if (!explicitDestination && !payeeMatch && actualPayee) {
        const tokenHolderName = (callerToken?.account?.fullName || client.fullName || "").trim()
        if (tokenHolderName && matchPayer(actualPayee, tokenHolderName)) {
          payeeMatch = true
        }
      }

      const verified = Boolean(parsed.found && !parsed.failed && amountMatch && payerMatch && payeeMatch)

      return {
        method: "receipt",
        provider: "cbe",
        verified,
        txnId: parsed.txnId,
        reference: parsed.reference,
        amount: actualAmount,
        expectedAmount: expectedAmt,
        amountMatch,
        payer: actualPayer,
        expectedPayer,
        payerMatch,
        payee: actualPayee,
        expectedPayee,
        payeeMatch,
        fee: parsed.fee,
        timestamp: parsed.timestamp || new Date().toISOString(),
        currency: parsed.currency,
        upstream: receipt,
      }
    }

    // Telebirr receipt verification
    const client = this.getTelebirrClient(callerToken, rawToken)
    let details = null
    try {
      details = await client.queryTransDetails(txnId)
    } catch (e) {
      details = { error: e.message }
    }

    let parsed = parseTelebirrTransDetails(details)
    let actualAmount = parsed?.amount || null
    let actualPayer = parsed?.payer || null
    let actualPayee = parsed?.payee || null
    let ref = parsed?.ref || txnId
    let timestamp = parsed?.timestamp || null
    let found = Boolean(parsed?.hasContent)

    // Fallback: If queryTransDetails yielded no details/amount, search recent transaction history
    if (!actualAmount) {
      try {
        const history = await client.queryTransList(1, 30, "all")
        const cleanTxnId = String(txnId).trim().toLowerCase()
        const matchedRecord = history.find((r) => {
          const ord = String(r.orderId || "").toLowerCase()
          const content = String(r.content || "").toLowerCase()
          const title = String(r.title || "").toLowerCase()
          return (
            ord.includes(cleanTxnId) ||
            content.includes(cleanTxnId) ||
            title.includes(cleanTxnId) ||
            (Array.isArray(r.fields)
              ? r.fields.some((f) => String(f?.value ?? f ?? "").toLowerCase().includes(cleanTxnId))
              : r.fields && Object.values(r.fields).some((v) => String(v?.value ?? v ?? "").toLowerCase().includes(cleanTxnId)))
          )
        })
        if (matchedRecord) {
          actualAmount = extractNumericAmount(matchedRecord.amount) || actualAmount
          actualPayer = matchedRecord.counterparty || actualPayer
          timestamp = matchedRecord.timestamp ? new Date(matchedRecord.timestamp).toISOString() : timestamp
          found = true
        }
      } catch {}
    }

    const { amountMatch, payerMatch, payeeMatch } = evaluateReceiptMatches({
      actualAmount,
      expectedAmt,
      actualPayer,
      expectedPayer,
      actualPayee,
      expectedPayee,
    })

    const code = details?.responseCode || details?.jsonContent?.responseCode
    const gatewayOk = code != null ? isSuccessCode(code) : true
    const notFailed = !parsed?.isFailed && !/fail|cancel|reject/i.test(String(parsed?.status || ""))
    const verified = Boolean(found && gatewayOk && notFailed && amountMatch && payerMatch && payeeMatch)

    return {
      method: "receipt",
      provider: "telebirr",
      verified,
      txnId: details?.transId || details?.orderId || txnId,
      reference: ref,
      amount: actualAmount,
      expectedAmount: expectedAmt,
      amountMatch,
      payer: actualPayer,
      expectedPayer,
      payerMatch,
      payee: actualPayee,
      expectedPayee,
      payeeMatch,
      timestamp: timestamp || new Date().toISOString(),
      currency: "ETB",
      upstream: details,
    }
  }

  /**
   * Method 2: Verify payment by scanning transaction history (Telebirr & CBE)
   */
  async verifyPaymentByHistory({ amount, from = null, withinMinutes = 60, provider = null, callerToken = null, rawToken = null } = {}) {
    this.syncClients()
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = tokenProvider || provider || this.resolveProvider({ body: { to: from } })
    const targetAmt = formatAmount(amount)
    const windowMs = (withinMinutes || 60) * 60 * 1000
    const now = Date.now()

    if (p === "cbe") {
      const client = this.getCbeClient(callerToken)
      const receipt = await client.getTransactionReceipt(from || "RECENT")
      const actualAmount = receipt?.amount ? formatAmount(receipt.amount) : null
      const matched = actualAmount === targetAmt
      return {
        method: "history",
        provider: "cbe",
        verified: matched,
        txnId: receipt?.transactionId || "",
        amount: actualAmount || targetAmt,
        expectedAmount: targetAmt,
        payer: receipt?.payer || from || "CBE Customer",
        timestamp: receipt?.paymentDate || new Date().toISOString(),
        currency: "ETB",
        upstream: receipt,
      }
    }

    // Telebirr history scanning
    const client = this.getTelebirrClient(callerToken, rawToken)
    const records = await client.queryTransList(1, 30, "1")
    const cleanFrom = from ? normalizePhone(from) : null

    const match = records.find((r) => {
      if (!r.isIncome) return false
      // Time window check
      if (r.timestamp && now - r.timestamp > windowMs) return false
      // Amount check
      const rAmt = String(r.amount).replace(/[+-]/g, "").trim()
      if (parseFloat(rAmt) !== parseFloat(targetAmt)) return false
      // Sender check if provided
      if (cleanFrom) {
        const party = normalizePhone(r.counterparty || "")
        if (party && !party.includes(cleanFrom) && !cleanFrom.includes(party)) {
          return false
        }
      }
      return true
    })

    if (!match) {
      return {
        method: "history",
        provider: "telebirr",
        verified: false,
        amount: targetAmt,
        message: `No matching incoming transfer of ${targetAmt} ETB found within the last ${withinMinutes} minutes`,
      }
    }

    return {
      method: "history",
      provider: "telebirr",
      verified: true,
      txnId: match.orderId,
      amount: targetAmt,
      payer: match.counterparty,
      timestamp: new Date(match.timestamp).toISOString(),
      currency: "ETB",
      record: match,
    }
  }

  /**
   * Universal Receive Money Gateway
   */
  async receiveMoney({
    method = null,
    txnId = null,
    from = null,
    to = null,
    receiver = null,
    amount = null,
    note = "",
    channel = "App",
    pin = null,
    withinMinutes = 60,
    provider = null,
    callerToken = null,
    rawToken = null,
  } = {}) {
    // Infer method if not explicitly passed
    let selectedMethod = (method || "").toLowerCase()
    if (!selectedMethod) {
      if (txnId) selectedMethod = "receipt"
      else if (from && !pin) selectedMethod = "history"
      else selectedMethod = "request"
    }

    if (selectedMethod === "receipt" || selectedMethod === "verify") {
      if (!txnId) throw new Error("txnId (transaction reference) is required for receipt verification")
      return this.verifyPaymentByReceipt({
        txnId,
        amount,
        from,
        payer: from,
        to: to || receiver,
        receiver: to || receiver,
        provider,
        callerToken,
        rawToken,
      })
    }

    if (selectedMethod === "history" || selectedMethod === "feed" || selectedMethod === "auto") {
      if (!amount) throw new Error("amount is required to verify payment against transaction history")
      return this.verifyPaymentByHistory({ amount, from, withinMinutes, provider, callerToken, rawToken })
    }

    throw new Error(`Unknown receive method: ${method}. Supported: 'receipt', 'history'`)
  }

  /**
   * Universal Bank Directory Listing
   */
  async getBanks({ provider = null, callerToken = null, rawToken = null } = {}) {
    const tokenProvider = callerToken?.provider || callerToken?.account?.provider || null
    const p = tokenProvider || provider || "all"
    const fetchCbe = async () => {
      const client = this.getCbeClient(callerToken)
      return client.getSupportedBanks().map((b) => ({ ...b, provider: "cbe" }))
    }
    const fetchTelebirr = async () => {
      const client = this.getTelebirrClient(callerToken, rawToken)
      const tbBanks = await client.getBankList().catch(() => [])
      return (Array.isArray(tbBanks) ? tbBanks : []).map(normalizeTelebirrBank)
    }

    if (p === "cbe") return fetchCbe()
    if (p === "telebirr") return fetchTelebirr()

    // Fetch both providers concurrently
    const [cbeRes, tbRes] = await Promise.allSettled([fetchCbe(), fetchTelebirr()])
    return [
      ...(cbeRes.status === "fulfilled" ? cbeRes.value : []),
      ...(tbRes.status === "fulfilled" ? tbRes.value : []),
    ]
  }
}

export const facade = new BankingFacade()
