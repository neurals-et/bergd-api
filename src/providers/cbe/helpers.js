/**
 * Bergd API: CBE Protocol Helpers & Models
 *
 * Account number validation and supported external bank directory.
 */

export const DEFAULT_CBE_API_BASE = "https://mb.cbe.com.et/api"

/**
 * Validates a 13-digit standard Commercial Bank of Ethiopia account number (starts with 1000).
 */
export function isCbeAccount(account) {
  if (!account) return false
  return /^1000\d{9}$/.test(String(account).trim())
}

/**
 * Supported Ethiopian banks accessible via CBE EthSwitch interbank transfer.
 */
export const SUPPORTED_EXTERNAL_BANKS = [
  { id: "awash", name: "Awash International Bank", code: "AWASH" },
  { id: "dashen", name: "Dashen Bank", code: "DASHEN" },
  { id: "abyssinia", name: "Bank of Abyssinia", code: "BOA" },
  { id: "telebirr", name: "Telebirr (Ethio Telecom)", code: "TELEBIRR" },
  { id: "wegagen", name: "Wegagen Bank", code: "WEGAGEN" },
  { id: "hibret", name: "Hibret Bank", code: "HIBRET" },
  { id: "coop", name: "Cooperative Bank of Oromia", code: "COOP" },
  { id: "oromia", name: "Oromia Bank", code: "OROMIA" },
  { id: "amhara", name: "Amhara Bank", code: "AMHARA" },
  { id: "berhan", name: "Berhan Bank", code: "BERHAN" },
  { id: "nib", name: "Nib International Bank", code: "NIB" },
  { id: "enat", name: "Enat Bank", code: "ENAT" },
  { id: "global", name: "Global Bank Ethiopia", code: "GLOBAL" },
  { id: "lion", name: "Lion International Bank", code: "LIB" },
  { id: "zamzam", name: "ZamZam Bank (Interest Free)", code: "ZAMZAM" },
  { id: "hijra", name: "Hijra Bank (Interest Free)", code: "HIJRA" },
  { id: "sinqee", name: "Sinqee Bank", code: "SINQEE" },
  { id: "tsedey", name: "Tsedey Bank", code: "TSEDEY" },
]

function parseCbeNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string") {
      const cleaned = value.replace(/,/g, "").replace(/[^\d.-]/g, "").trim()
      if (!cleaned) continue
      const parsed = Number(cleaned)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function getAccountNumber(entry) {
  if (!entry || typeof entry !== "object") return null
  return (
    entry.accountNumber ||
    entry.account_number ||
    entry.accountNo ||
    entry.account_no ||
    entry.accountId ||
    entry.account_id ||
    (typeof entry.account === "string" || typeof entry.account === "number" ? String(entry.account) : null) ||
    null
  )
}

/**
 * Extract the account array from any CBE /v1/accounts/mine response shape:
 * raw array, { accounts: [...] }, { data: [...] }, nested envelopes, or a single account record.
 */
export function extractCbeAccounts(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== "object") return []

  const listKeys = ["accounts", "data", "result", "items", "content", "records", "list", "body", "response"]
  for (const key of listKeys) {
    if (Array.isArray(payload[key])) return payload[key]
  }
  for (const key of ["data", "result", "payload", "body", "response"]) {
    const nested = payload[key]
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) continue
    for (const innerKey of listKeys) {
      if (Array.isArray(nested[innerKey])) return nested[innerKey]
    }
  }
  if (getAccountNumber(payload)) return [payload]
  for (const key of ["data", "result", "payload", "body", "response"]) {
    const nested = payload[key]
    if (nested && typeof nested === "object" && !Array.isArray(nested) && getAccountNumber(nested)) {
      return [nested]
    }
  }
  return []
}

/**
 * Normalize a raw CBE account entry into the unified Account shape.
 */
export function normalizeCbeAccount(entry) {
  const availableNum = parseCbeNumber(
    entry?.availableBalance,
    entry?.available_balance,
    entry?.available,
    entry?.onlineActualBalance,
    entry?.online_actual_balance,
    entry?.usableBalance,
    entry?.clearedBalance,
    entry?.clearBalance,
    entry?.workingBalance,
    entry?.working_balance,
  )
  const balanceNum = parseCbeNumber(
    entry?.balance,
    entry?.currentBalance,
    entry?.current_balance,
    entry?.ledgerBalance,
    entry?.ledger_balance,
    entry?.bookBalance,
    entry?.book_balance,
    entry?.actualBalance,
    entry?.actual_balance,
    entry?.amount,
  )
  const balance = balanceNum ?? availableNum ?? 0
  const available = availableNum ?? balanceNum ?? 0

  return {
    provider: "cbe",
    accountId: getAccountNumber(entry),
    accountType:
      entry?.accountType ||
      entry?.account_type ||
      entry?.accountCategory ||
      entry?.category ||
      entry?.productName ||
      entry?.type ||
      "SAVING",
    accountName:
      entry?.accountName ||
      entry?.account_name ||
      entry?.accountHolderName ||
      entry?.holderName ||
      entry?.customerName ||
      entry?.title ||
      "CBE Account",
    balance,
    available,
    currency: entry?.currency || entry?.currencyCode || "ETB",
    status: entry?.status || entry?.accountStatus || "ACTIVE",
  }
}

const RECEIPT_FAILURE_STATUSES = new Set([
  "ERROR",
  "FAILED",
  "FAILURE",
  "DECLINED",
  "REJECTED",
  "CANCELLED",
  "CANCELED",
])

function formatReceiptAmount(raw, allowZero = false) {
  if (raw == null) return null
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null
    if (allowZero ? raw >= 0 : raw > 0) return raw.toFixed(2)
    return null
  }
  const match = String(raw).replace(/,/g, "").trim().match(/([0-9]+(?:\.[0-9]+)?)/)
  if (!match) return null
  const num = parseFloat(match[1])
  if (!Number.isFinite(num)) return null
  if (allowZero ? num >= 0 : num > 0) return num.toFixed(2)
  return null
}

/**
 * Extract the bare receipt token from a CBE mbreciept.cbe.com.et share link or token string.
 */
export function extractCbeReceiptToken(raw) {
  const s = String(raw || "").trim()
  const match = s.match(/mbreciept\.cbe\.com\.et\/([A-Za-z0-9_-]+)/i)
  return (match?.[1] ?? s).replace(/[.,)\]]+$/, "")
}

/**
 * Normalize a raw CBE /v1/transactions/public/transaction-detail/:id response.
 */
export function normalizeCbeReceipt(receipt = {}, fallbackTxnId = "") {
  const cleanFallback = extractCbeReceiptToken(fallbackTxnId)
  const txnId = receipt?.id || receipt?.transactionId || cleanFallback
  const reference = receipt?.id || receipt?.reference || receipt?.transactionId || cleanFallback
  const amount =
    formatReceiptAmount(receipt?.amountCredited) ||
    formatReceiptAmount(receipt?.amountDebited) ||
    formatReceiptAmount(receipt?.amount) ||
    null

  const payer =
    [receipt?.debitAccountHolder, receipt?.debitAccountNo].filter(Boolean).join(" ").trim() ||
    receipt?.payer ||
    null
  const payee =
    [receipt?.creditAccountHolder, receipt?.creditAccountNo].filter(Boolean).join(" ").trim() ||
    receipt?.payee ||
    receipt?.toAccount ||
    receipt?.creditAccount ||
    receipt?.beneficiary ||
    null

  const serviceCharge = formatReceiptAmount(receipt?.serviceChargeValue, true)
  const vat = formatReceiptAmount(receipt?.vatValue, true)
  const fee =
    serviceCharge != null || vat != null
      ? (Number(serviceCharge || 0) + Number(vat || 0)).toFixed(2)
      : formatReceiptAmount(receipt?.fee, true) || "0.00"

  const timestamp =
    receipt?.processingDate ||
    receipt?.authDate ||
    (Array.isArray(receipt?.dateTimes) ? receipt.dateTimes[0] : null) ||
    receipt?.paymentDate ||
    receipt?.timestamp ||
    null

  const currency = receipt?.creditCurrency || receipt?.debitCurrency || receipt?.currency || "ETB"
  const found = Boolean(amount != null || receipt?.id || receipt?.transactionId || receipt?.reference)
  const rawBizStatus = String(receipt?.businessStatus || "").trim().toUpperCase()
  const rawStatus = String(receipt?.status || "").trim().toUpperCase()
  const failed = Boolean(
    receipt?.verified === false ||
    RECEIPT_FAILURE_STATUSES.has(rawStatus) ||
    RECEIPT_FAILURE_STATUSES.has(rawBizStatus),
  )

  return {
    txnId,
    reference,
    amount,
    payer,
    payee,
    fee,
    timestamp,
    currency,
    found,
    failed,
  }
}

/**
 * Normalize a raw CBE /v1/accounts/info/:acc (or external lookup) response.
 */
export function normalizeCbeLookup(info = {}) {
  const catObj =
    info?.accountCategory && typeof info.accountCategory === "object" && !Array.isArray(info.accountCategory)
      ? info.accountCategory
      : null
  const category =
    (typeof info?.accountCategory === "string" && info.accountCategory.trim() ? info.accountCategory.trim() : null) ||
    catObj?.description ||
    catObj?.shortName ||
    info?.accountCategoryDescription ||
    info?.accountCategoryShortName ||
    "SAVING"
  const holderName =
    info?.accountHolder ||
    info?.accountHolderName ||
    info?.holderName ||
    info?.accountName ||
    info?.name ||
    null
  const active =
    typeof info?.active === "boolean"
      ? info.active
      : typeof catObj?.canTransfer === "boolean"
        ? catObj.canTransfer
        : true

  return {
    holderName,
    category,
    currency: info?.currencyCode || info?.currency || "ETB",
    active,
  }
}
