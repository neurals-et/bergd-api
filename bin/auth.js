#!/usr/bin/env node

/**
 * Bergd API: Account Signup & API Key Generator CLI
 *
 * Connects Telebirr or Commercial Bank of Ethiopia (CBE) accounts and binds
 * scoped `bgd_...` caller tokens. Zero runtime dependencies.
 */

import crypto from "node:crypto"
import readline from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { loadEnv, loadConfig, saveConfig } from "../src/core/config.js"
import {
  bindAccountToCallerToken,
  encryptSecret,
  encryptPinForStorage,
  walletSecretKey,
} from "../src/core/vault.js"
import { normalizePhone, maskPhone, APP_VERSION } from "../src/core/utils.js"
import { TelebirrClient } from "../src/providers/telebirr/client.js"
import { isSuccessCode } from "../src/providers/telebirr/helpers.js"
import { CbeClient } from "../src/providers/cbe/client.js"
import { generateCbeDeviceId } from "../src/providers/cbe/crypto.js"
import { extractCbeAccounts, normalizeCbeAccount } from "../src/providers/cbe/helpers.js"

loadEnv()

// ── Minimal theme (respects NO_COLOR & non-TTY) ─────────────────────────────

const useColor = Boolean(output.isTTY && !process.env.NO_COLOR)
const paint = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text))

const ui = {
  bold: paint("1"),
  dim: paint("2"),
  accent: paint("36"), // cyan
  ok: paint("32"), // green
  warn: paint("33"), // yellow
  err: paint("31"), // red
  muted: paint("90"), // gray
  reset: useColor ? "\x1b[0m" : "",
}

const GLYPH = {
  brand: "◆",
  step: "◇",
  rail: "│",
  end: "└",
  ok: "✓",
  err: "×",
  warn: "!",
  dot: "●",
  hollow: "○",
  arrow: "›",
}

const rail = () => `  ${ui.muted(GLYPH.rail)}  `
const hr = (width = 56) => `  ${ui.muted("─".repeat(width))}`

function clearScreen() {
  if (output.isTTY) {
    output.write("\x1b[2J\x1b[H")
  }
}

function header(subtitle = null) {
  const title = `${ui.accent(GLYPH.brand)}  ${ui.bold("bergd-api authentication")}`
  const suffix = subtitle ? `  ${ui.muted("·")}  ${ui.dim(subtitle)}` : ""
  console.log(`\n  ${title}${suffix}\n`)
}

function stepHeading(step, total, title) {
  const badge = total ? ui.muted(`${step}/${total}`) : ui.accent(GLYPH.step)
  console.log(`  ${badge}  ${ui.bold(title)}`)
  console.log(rail().trimEnd())
}

function noteOk(message) {
  console.log(`${rail()}${ui.ok(GLYPH.ok)}  ${message}`)
}

function noteWarn(message) {
  console.log(`${rail()}${ui.warn(GLYPH.warn)}  ${ui.warn(message)}`)
}

function noteErr(message) {
  console.log(`${rail()}${ui.err(GLYPH.err)}  ${ui.err(message)}`)
}

function noteInfo(message) {
  console.log(`${rail()}${ui.dim(message)}`)
}

function endRail(message = "") {
  if (message) {
    console.log(`  ${ui.muted(GLYPH.end)}  ${message}`)
  } else {
    console.log(`  ${ui.muted(GLYPH.end)}`)
  }
}

async function waitPrompt(rl, message = "Press Enter to continue") {
  await rl.question(`\n  ${ui.muted(message)} ${ui.dim("↵")} `)
}

async function ask(rl, label, { hint = "", indent = true } = {}) {
  const prefix = indent ? rail() : "  "
  const suffix = hint ? ` ${ui.muted(hint)}` : ""
  return rl.question(`${prefix}${label}${suffix} ${ui.accent(GLYPH.arrow)} `)
}

async function withSpinner(label, fn) {
  if (!output.isTTY) {
    console.log(`${rail()}${ui.dim(`${label}...`)}`)
    return fn()
  }
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  let i = 0
  output.write(`${rail()}${ui.accent(frames[0])}  ${ui.dim(label)}`)
  const timer = setInterval(() => {
    i = (i + 1) % frames.length
    output.write(`\r${rail()}${ui.accent(frames[i])}  ${ui.dim(label)}`)
  }, 80)
  try {
    const result = await fn()
    clearInterval(timer)
    output.write(`\r\x1b[2K`)
    return result
  } catch (err) {
    clearInterval(timer)
    output.write(`\r\x1b[2K`)
    throw err
  }
}

const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O[ -~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x40-\x5f])/g
const stripAnsi = (value) => String(value ?? "").replace(ANSI_RE, "")
const isCancelledInputError = (err) =>
  err?.name === "AbortError" || err?.code === "ERR_USE_AFTER_CLOSE" || err?.code === "ABORT_ERR"
const isValidPin = (pin) => /^\d{4,12}$/.test(pin)
const normalizeOtp = (raw) => stripAnsi(raw).replace(/[\s-]+/g, "")

function eraseBullets(count) {
  if (count > 0) output.write("\b \b".repeat(count))
}

function deleteLastWord(chars) {
  let removed = 0
  while (chars.length > 0 && /\s/.test(chars[chars.length - 1])) {
    chars.pop()
    removed += 1
  }
  while (chars.length > 0 && !/\s/.test(chars[chars.length - 1])) {
    chars.pop()
    removed += 1
  }
  return removed
}

/**
 * Read a masked secret (PIN or passphrase) without readline interference.
 * Detaches readline keypress listeners and restores terminal raw state on exit
 * so secrets are never echoed, leaked into history, or corrupted by escape sequences.
 */
async function promptSecret(promptText, { trim = true, rl = null } = {}) {
  const formatted = `${rail()}${promptText} ${ui.accent(GLYPH.arrow)} `

  if (!input.isTTY) {
    if (rl) {
      const answer = await rl.question(formatted)
      return trim ? answer.trim() : answer
    }
    const localRl = readline.createInterface({ input, output })
    try {
      const answer = await localRl.question(formatted)
      return trim ? answer.trim() : answer
    } finally {
      localRl.close()
    }
  }

  return new Promise((resolve) => {
    const wasRaw = Boolean(input.isRaw)
    const wasPaused = Boolean(rl?.paused)
    const savedKeypress = input.listeners("keypress")
    for (const listener of savedKeypress) {
      input.removeListener("keypress", listener)
    }
    rl?.pause()

    output.write(formatted)
    const chars = []
    let escState = "normal" // normal | esc | csi | ss3 | osc | oscEsc
    let csiBuf = ""
    let settled = false

    const cleanup = () => {
      if (settled) return
      settled = true
      input.removeListener("data", onData)
      try {
        input.setRawMode(wasRaw)
      } catch {}
      if (rl) {
        rl.line = ""
        rl.cursor = 0
      }
      for (const listener of savedKeypress) {
        input.on("keypress", listener)
      }
      if (rl && !wasPaused) {
        rl.resume()
      }
    }

    const finish = (value) => {
      cleanup()
      output.write("\n")
      resolve(trim ? value.trim() : value)
    }

    const abort = () => {
      cleanup()
      output.write("\n")
      process.exit(130)
    }

    const handleNormalChar = (char) => {
      const code = char.codePointAt(0)
      if (char === "\n" || char === "\r" || char === "\u0004") {
        finish(chars.join(""))
        return true
      }
      if (char === "\u0003") {
        abort()
        return true
      }
      if (char === "\u007f" || char === "\b") {
        if (chars.length > 0) {
          chars.pop()
          eraseBullets(1)
        }
        return false
      }
      if (char === "\u0015") { // Ctrl+U: clear entire line
        eraseBullets(chars.length)
        chars.length = 0
        return false
      }
      if (char === "\u0017") { // Ctrl+W: delete previous word
        eraseBullets(deleteLastWord(chars))
        return false
      }
      if (char === "\u001b") {
        escState = "esc"
        return false
      }
      // Drop other non-printable control characters so they cannot corrupt the secret.
      if (code < 0x20 || code === 0x7f) {
        return false
      }
      chars.push(char)
      output.write(ui.muted("•"))
      return false
    }

    const onData = (chunk) => {
      const text = chunk.toString("utf-8")
      for (const char of text) {
        if (escState === "normal") {
          if (handleNormalChar(char)) return
          continue
        }
        if (escState === "esc") {
          if (char === "[") {
            escState = "csi"
            csiBuf = ""
          } else if (char === "O") {
            escState = "ss3"
          } else if (char === "]") {
            escState = "osc"
          } else if (char === "\u007f" || char === "\b") {
            eraseBullets(deleteLastWord(chars))
            escState = "normal"
          } else if (char === "\u001b") {
            escState = "esc"
          } else {
            escState = "normal"
          }
          continue
        }
        if (escState === "csi") {
          const code = char.charCodeAt(0)
          if (code >= 0x40 && code <= 0x7e) {
            // Bracketed paste markers (\x1b[200~ and \x1b[201~) and all cursor/edit
            // sequences are consumed without leaking bytes into the secret buffer.
            escState = "normal"
            csiBuf = ""
          } else if (code >= 0x20 && code <= 0x3f && csiBuf.length < 32) {
            csiBuf += char
          } else {
            escState = "normal"
            csiBuf = ""
            if (handleNormalChar(char)) return
          }
          continue
        }
        if (escState === "ss3") {
          escState = "normal"
          if (char === "\r" || char === "\n" || char === "\u0003" || char === "\u0004") {
            if (handleNormalChar(char)) return
          }
          continue
        }
        if (escState === "osc") {
          if (char === "\u0007") {
            escState = "normal"
          } else if (char === "\u001b") {
            escState = "oscEsc"
          } else if (char === "\u0003") {
            abort()
            return
          }
          continue
        }
        if (escState === "oscEsc") {
          escState = "normal"
          if (char !== "\\" && handleNormalChar(char)) return
        }
      }
    }

    input.setRawMode(true)
    input.resume()
    input.on("data", onData)
  })
}

function printSuccessCard({ provider, phone, accountNumber, token, record, pinStored, extraNote = null }) {
  const accountDisplay = phone ? maskPhone(phone) : accountNumber || "—"
  const scopes = (record?.scopes || ["read", "send", "receive", "bank"]).join(", ")
  const vaultLabel = pinStored ? "Encrypted (AES-256-GCM)" : "Not stored"
  const row = (label, value) => `  ${ui.muted(label.padEnd(11))}  ${value}`

  console.log(`  ${ui.ok(GLYPH.ok)}  ${ui.bold("Account connected & API key ready")}`)
  console.log(hr())
  console.log(row("Label", `${ui.bold(record?.name || "default")} ${ui.muted(`(${record?.id || "token"})`)}`))
  console.log(row("Provider", provider.toUpperCase()))
  console.log(row("Account", accountDisplay))
  console.log(row("Scopes", scopes))
  console.log(row("PIN vault", vaultLabel))
  console.log(row("API key", ui.accent(ui.bold(token))))
  console.log(hr())
  console.log(`  ${ui.warn(`${GLYPH.warn}  Save this API key now. It is shown only once and cannot be recovered.`)}`)
  console.log()
  console.log(`  ${ui.dim("Use in requests")}`)
  console.log(`  ${ui.muted(`curl -s http://localhost:3889/api/balance \\`)}`)
  console.log(`  ${ui.muted(`  -H "Authorization: Bearer ${token}"`)}`)
  if (extraNote) {
    console.log(`\n  ${ui.muted(extraNote)}`)
  }
  console.log()
}

// ── Shared prompts ──────────────────────────────────────────────────────────

async function promptScopes(rl, subtitle, stepNum = 3, totalSteps = 3) {
  clearScreen()
  header(subtitle)
  stepHeading(stepNum, totalSteps, "Permissions")

  const presets = [
    ["1", "Full access", "read, send, receive, bank", ["read", "send", "receive", "bank"]],
    ["2", "Read & receive", "read, receive", ["read", "receive"]],
    ["3", "Read & send", "read, send, bank", ["read", "send", "bank"]],
    ["4", "Read only", "read", ["read"]],
    ["5", "Full + raw", "read, send, receive, bank, raw", ["read", "send", "receive", "bank", "raw"]],
    ["6", "Custom", "choose individual scopes", null],
  ]

  for (const [num, label, desc] of presets) {
    console.log(`${rail()}${ui.accent(num)}  ${label.padEnd(16)} ${ui.muted(desc)}`)
  }
  console.log(rail().trimEnd())

  const valid = ["read", "send", "receive", "bank", "raw"]
  while (true) {
    const choice = (await ask(rl, "Select", { hint: "[1-6, default 1]" })).trim() || "1"
    const match = presets.find(([num]) => num === choice)
    if (!match) {
      noteErr("Enter a number from 1 to 6.")
      continue
    }
    if (match[3]) {
      endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim(match[2])}`)
      return match[3]
    }
    const inputStr = await ask(rl, "Scopes", { hint: `(${valid.join(", ")}, Enter for full access)` })
    if (!inputStr.trim()) {
      endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim("read, send, receive, bank")}`)
      return ["read", "send", "receive", "bank"]
    }
    const selected = [
      ...new Set(
        inputStr
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter((s) => valid.includes(s)),
      ),
    ]
    if (selected.length === 0) {
      noteErr(`No valid scopes entered. Choose from: ${valid.join(", ")}.`)
      continue
    }
    endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim(selected.join(", "))}`)
    return selected
  }
}

async function promptKeyLabel(rl) {
  while (true) {
    const raw = (await ask(rl, "Key label", { hint: "(optional, 2–40 chars)" })).trim()
    if (!raw) return ""
    if (raw.length < 2 || raw.length > 40) {
      noteErr("Key label must be 2–40 characters (or press Enter for default).")
      continue
    }
    return raw
  }
}

async function promptPhone(rl) {
  while (true) {
    const rawPhone = await ask(rl, "Phone number", { hint: "(09…, Enter to cancel)" })
    if (!rawPhone.trim()) return null
    const phone = normalizePhone(rawPhone)
    if (!phone || phone.length < 9) {
      noteErr("Invalid Ethiopian phone number. Try again or press Enter to cancel.")
      continue
    }
    return phone
  }
}

async function askRetry(rl, label = "Retry?") {
  while (true) {
    let ans
    try {
      ans = (await ask(rl, label, { hint: "[Y/n]" })).trim().toLowerCase()
    } catch {
      return false
    }
    if (ans === "" || ans === "y" || ans === "yes") return true
    if (ans === "n" || ans === "no") return false
    noteErr("Enter y or n.")
  }
}

async function askOtpFailureAction(rl) {
  while (true) {
    let ans
    try {
      ans = (await ask(rl, "Retry?", { hint: "[Y/n, s=resend]" })).trim().toLowerCase()
    } catch {
      return "cancel"
    }
    if (ans === "" || ans === "y" || ans === "yes") return "retry"
    if (ans === "s" || ans === "resend") return "resend"
    if (ans === "n" || ans === "no") return "cancel"
    noteErr("Enter y, s (resend SMS), or n.")
  }
}

// ── Account signup flows ────────────────────────────────────────────────────

async function sendTelebirrOtpWithRetry(rl, client, phone) {
  while (true) {
    try {
      const smsRes = await withSpinner("Sending SMS OTP", async () => {
        await client.init().catch(() => {})
        let res = await client.sendLoginSms(phone)
        if (!isSuccessCode(res?.responseCode)) {
          res = await client.sendNewDeviceSms(phone)
        }
        return res
      })
      if (isSuccessCode(smsRes?.responseCode)) {
        return true
      }
      noteErr(`SMS OTP failed (${smsRes?.responseCode || "error"}): ${smsRes?.responseDesc || "rejected"}`)
    } catch (e) {
      noteErr(`Could not reach Telebirr: ${e.message}`)
    }
    if (!(await askRetry(rl, "Retry sending SMS OTP?"))) {
      return false
    }
  }
}

async function telebirrOtpSignup(rl) {
  const title = "Telebirr"
  clearScreen()
  header(title)
  stepHeading(1, 3, "Account details")

  const rawName = await promptKeyLabel(rl)
  const phone = await promptPhone(rl)
  if (!phone) {
    endRail()
    return
  }

  const client = new TelebirrClient({
    isScoped: true,
    deviceId: crypto.randomBytes(8).toString("hex"),
  })
  if (!(await sendTelebirrOtpWithRetry(rl, client, phone))) {
    endRail()
    return
  }

  endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim(`OTP sent to ${maskPhone(phone)}`)}`)
  console.log()
  stepHeading(2, 3, "Verify SMS code")

  let raw = null
  while (true) {
    const rawOtp = await ask(rl, "OTP code", { hint: "(Enter to cancel)" })
    if (!rawOtp.trim()) {
      endRail()
      return
    }
    const otp = normalizeOtp(rawOtp)
    if (!/^\d{4,10}$/.test(otp)) {
      noteErr("OTP must be 4–10 digits.")
      continue
    }

    try {
      raw = await withSpinner("Verifying OTP", async () => {
        let res = await client.loginOtp(phone, otp)
        if (!res?.token && !isSuccessCode(res?.responseCode)) {
          res = await client.identityVerifyByOtp(phone, otp)
        }
        return res
      })
      if (isSuccessCode(raw?.responseCode) || raw?.token) break
      noteErr(`OTP rejected (${raw?.responseCode || "error"}): ${raw?.responseDesc || "invalid code"}`)
      raw = null
    } catch (e) {
      noteErr(`Verification failed: ${e.message}`)
      raw = null
    }

    const action = await askOtpFailureAction(rl)
    if (action === "cancel") {
      endRail()
      return
    }
    if (action === "resend") {
      if (!(await sendTelebirrOtpWithRetry(rl, client, phone))) {
        endRail()
        return
      }
      noteOk(`OTP resent to ${maskPhone(phone)}`)
    }
  }

  endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim("Verified")}`)
  let sessionToken = raw?.token || client.getToken()
  let optPin = ""

  if (sessionToken) {
    while (true) {
      const enteredPin = await promptSecret("PIN for auto-reauth (encrypted with API key, Enter to skip)", { rl })
      if (!enteredPin) break
      if (isValidPin(enteredPin)) {
        optPin = enteredPin
        break
      }
      noteErr("PIN must be 4–12 digits (or press Enter to skip).")
    }
  } else {
    noteInfo("PIN required to finish Telebirr login.")
    while (true) {
      const enteredPin = await promptSecret("Telebirr PIN (Enter to cancel)", { rl })
      if (!enteredPin) {
        endRail()
        return
      }
      if (!isValidPin(enteredPin)) {
        noteErr("PIN must be 4–12 digits.")
        continue
      }
      try {
        const pinRes = await withSpinner("Completing PIN login", () => client.loginPin(phone, enteredPin))
        if (pinRes?.token || isSuccessCode(pinRes?.responseCode)) {
          sessionToken = pinRes?.token || client.getToken()
          optPin = enteredPin
          if (sessionToken) break
          noteErr("Telebirr did not issue a usable session token.")
        } else {
          noteErr(`PIN rejected (${pinRes?.responseCode || "error"}): ${pinRes?.responseDesc || "failed"}`)
        }
      } catch (e) {
        noteErr(`PIN login failed: ${e.message}`)
      }
      if (!(await askRetry(rl, "Retry PIN?"))) {
        endRail()
        return
      }
    }
  }

  const keyName = rawName || `telebirr-${phone}`
  const scopes = await promptScopes(rl, title, 3, 3)

  const binding = bindAccountToCallerToken({
    provider: "telebirr",
    accountData: {
      phone,
      token: sessionToken,
      deviceId: client.getDeviceId(),
    },
    defaultName: keyName,
    scopes,
  })

  let pinStored = false
  if (optPin) {
    try {
      const pinEnc = encryptPinForStorage(optPin, binding.token)
      if (pinEnc) {
        const cfg = loadConfig()
        const rec = (cfg.callerTokens || []).find((t) => t.id === binding.record.id)
        if (rec?.account) {
          rec.account.pinEnc = pinEnc
          if (rec.accounts?.telebirr) rec.accounts.telebirr.pinEnc = pinEnc
          saveConfig({ callerTokens: cfg.callerTokens })
          pinStored = true
        }
      }
    } catch {}
  }

  clearScreen()
  header(title)
  printSuccessCard({
    provider: "telebirr",
    phone,
    token: binding.token,
    record: binding.record,
    pinStored,
  })
  await waitPrompt(rl)
}

async function requestCbeOtpWithRetry(rl, client, phone) {
  while (true) {
    try {
      const otpReq = await withSpinner("Requesting SMS OTP", () => client.requestOtp(phone))
      const verificationId = otpReq?.verificationId || otpReq?.tfaToken
      if (verificationId) {
        return verificationId
      }
      noteErr("CBE did not return a verificationId.")
    } catch (e) {
      noteErr(`OTP request failed: ${e.message}`)
    }
    if (!(await askRetry(rl, "Retry sending SMS OTP?"))) {
      return null
    }
  }
}

async function cbeOtpSignup(rl) {
  const title = "CBE"
  clearScreen()
  header(title)
  stepHeading(1, 3, "Mobile banking credentials")

  const rawName = await promptKeyLabel(rl)
  const phone = await promptPhone(rl)
  if (!phone) {
    endRail()
    return
  }

  const client = new CbeClient({
    persist: false,
    deviceId: generateCbeDeviceId(),
  })
  const previousPhone = normalizePhone(client.phone)

  let pin = ""
  let signInRes = null
  while (true) {
    const enteredPin = await promptSecret("CBE PIN (Enter to cancel)", { rl })
    if (!enteredPin) {
      endRail()
      return
    }
    if (!isValidPin(enteredPin)) {
      noteErr("PIN must be 4–12 digits.")
      continue
    }

    try {
      signInRes = await withSpinner("Verifying CBE PIN", () => client.signInPin(phone, enteredPin))
      if (client.token) {
        pin = enteredPin
        break
      }
      noteErr(`PIN rejected: ${signInRes?.reason || "no interim token returned"}`)
    } catch (e) {
      noteErr(`PIN sign-in failed: ${e.message}`)
    }

    if (!(await askRetry(rl, "Retry PIN?"))) {
      endRail()
      return
    }
  }

  let pinEnc = null
  if (walletSecretKey()) {
    try { pinEnc = encryptSecret(pin) } catch {}
  }

  let skipOtp = signInRes?.tfaRequired === false
  if (!skipOtp && client.getTwoFactorToken() && (!previousPhone || previousPhone === phone)) {
    skipOtp = await withSpinner("Checking trusted device", () => client.probeTrustedDevice())
  }

  let finalToken = null
  if (skipOtp) {
    finalToken = client.promoteInterimToken()
    endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim("Trusted device · SMS OTP skipped")}`)
  } else {
    let verificationId = await requestCbeOtpWithRetry(rl, client, phone)
    if (!verificationId) {
      endRail()
      return
    }

    endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim(`OTP sent to ${maskPhone(phone)}`)}`)
    console.log()
    stepHeading(2, 3, "Verify SMS code")

    let verifyRes = null
    while (true) {
      const rawOtp = await ask(rl, "OTP code", { hint: "(Enter to cancel)" })
      if (!rawOtp.trim()) {
        endRail()
        return
      }
      const otp = normalizeOtp(rawOtp)
      if (!/^\d{4,10}$/.test(otp)) {
        noteErr("OTP must be 4–10 digits.")
        continue
      }

      try {
        verifyRes = await withSpinner("Validating 2FA code", () => client.verifyOtp(verificationId, otp))
        break
      } catch (e) {
        noteErr(`OTP validation failed: ${e.message}`)
      }

      const action = await askOtpFailureAction(rl)
      if (action === "cancel") {
        endRail()
        return
      }
      if (action === "resend") {
        verificationId = await requestCbeOtpWithRetry(rl, client, phone)
        if (!verificationId) {
          endRail()
          return
        }
        noteOk(`OTP resent to ${maskPhone(phone)}`)
      }
    }

    const deviceToken =
      verifyRes?.token || verifyRes?.tfaToken || verifyRes?.deviceToken || client.getTwoFactorToken()
    // Passphrase verification is required after OTP unless CBE explicitly says false.
    const needsPassphrase =
      verifyRes?.passphraseRequired !== false &&
      String(verifyRes?.verifyTokenWithPassphrase).toLowerCase() !== "false"

    if (needsPassphrase) {
      if (!deviceToken) {
        noteErr("Passphrase required, but CBE returned no device token.")
        endRail()
        await waitPrompt(rl)
        return
      }

      noteInfo("Account passphrase required")
      let passRes = null
      while (true) {
        const passphrase = await promptSecret("Passphrase (Enter to cancel)", { trim: false, rl })
        if (!passphrase) {
          endRail()
          return
        }

        try {
          passRes = await withSpinner("Verifying passphrase", () => client.verifyPassphrase(deviceToken, passphrase))
          if (passRes?.status !== "ERROR") break
          noteErr(`Passphrase rejected: ${passRes?.reason || passRes?.message || "failed"}`)
          passRes = null
        } catch (e) {
          noteErr(`Passphrase failed: ${e.message}`)
          passRes = null
        }

        if (!(await askRetry(rl, "Retry passphrase?"))) {
          endRail()
          return
        }
      }

      const sessionToken = passRes?.sessionToken || client.getIssuedToken() || null
      finalToken =
        sessionToken && sessionToken !== deviceToken
          ? (client.setToken(sessionToken), sessionToken)
          : client.promoteInterimToken()
    } else {
      const sessionToken = verifyRes?.sessionToken || verifyRes?.accessToken || null
      finalToken =
        sessionToken && sessionToken !== deviceToken
          ? (client.setToken(sessionToken), sessionToken)
          : client.promoteInterimToken()
    }

    endRail(`${ui.ok(GLYPH.ok)}  ${ui.dim("Verified")}`)
  }

  if (!finalToken) finalToken = client.promoteInterimToken() || client.getToken()
  if (!finalToken) {
    noteErr("CBE did not issue a usable session token.")
    await waitPrompt(rl)
    return
  }

  let accountNumber = client.accountNumber || null
  if (!accountNumber) {
    try {
      const accList = await withSpinner("Loading account details", () => client.getAccounts())
      const first = extractCbeAccounts(accList).map(normalizeCbeAccount).find((acc) => acc.accountId)
      accountNumber = first?.accountId || null
      if (accountNumber) client.setAccountNumber(accountNumber)
    } catch {}
  }

  const keyName = rawName || `cbe-${accountNumber || phone}`
  const scopes = await promptScopes(rl, title, 3, 3)

  const binding = bindAccountToCallerToken({
    provider: "cbe",
    accountData: {
      phone,
      accountNumber,
      accessToken: finalToken,
      token: finalToken,
      tokenIssuedAt: client.tokenIssuedAt,
      tokenExpiresIn: client.tokenExpiresIn,
      twoFactorToken: client.getTwoFactorToken() || null,
      twoFactorValidTo: client.twoFactorValidTo || null,
      refreshToken: client.getRefreshToken() || null,
      refreshTokenIssuedAt: client.refreshTokenIssuedAt || null,
      refreshTokenExpiresIn: client.refreshTokenExpiresIn || null,
      deviceId: client.getDeviceId(),
      deviceModel: client.deviceModel,
      appId: client.appId,
      appVersion: client.appVersion,
      fullName: client.fullName || null,
      customerId: client.customerId || null,
      ...(pinEnc ? { pinEnc } : {}),
    },
    defaultName: keyName,
    scopes,
  })

  clearScreen()
  header(title)
  printSuccessCard({
    provider: "cbe",
    phone,
    accountNumber,
    token: binding.token,
    record: binding.record,
    pinStored: Boolean(pinEnc),
    extraNote: client.getTwoFactorToken()
      ? "Device trust saved (6-month token); future PIN sign-ins can skip SMS OTP."
      : null,
  })
  await waitPrompt(rl)
}

// ── Account management flows ────────────────────────────────────────────────

function buildTokenTable(tokens) {
  const rows = tokens.map((t) => {
    const acc = t.account || t.accounts?.[t.provider] || {}
    const isLinked = Boolean(acc.token || acc.accessToken)
    const isRevoked = Boolean(t.revokedAt)
    return {
      id: t.id || "—",
      label: t.name || "—",
      provider: (t.provider || acc.provider || "—").toUpperCase(),
      account: acc.accountNumber || maskPhone(t.phone || acc.phone) || "—",
      scopes: (t.scopes || ["read", "send", "receive", "bank"]).join(","),
      state: isRevoked ? "revoked" : isLinked ? "active" : "unlinked",
    }
  })

  const cols = [
    ["id", "ID", 8],
    ["label", "LABEL", 8],
    ["provider", "PROVIDER", 8],
    ["account", "ACCOUNT", 10],
    ["scopes", "SCOPES", 8],
  ].map(([key, title, min]) => ({
    key,
    title,
    width: Math.max(min, title.length, ...rows.map((r) => r[key].length)),
  }))

  return { rows, cols }
}

async function listTokensFlow(rl = null, { showHeader = true } = {}) {
  if (rl) clearScreen()
  if (showHeader) header("Accounts & keys")

  const tokens = loadConfig().callerTokens || []
  if (tokens.length === 0) {
    console.log(`  ${ui.muted("No API keys yet.")}\n`)
    if (rl) await waitPrompt(rl)
    return
  }

  const { rows, cols } = buildTokenTable(tokens)
  const totalWidth = cols.reduce((sum, c) => sum + c.width + 2, 0) + 10

  const headerLine =
    cols.map((c) => ui.muted(c.title.padEnd(c.width))).join("  ") + `  ${ui.muted("STATUS")}`
  console.log(`  ${headerLine}`)
  console.log(hr(Math.max(52, totalWidth)))

  let activeCount = 0
  let unlinkedCount = 0
  let revokedCount = 0

  for (const r of rows) {
    let statusBadge
    if (r.state === "revoked") {
      revokedCount += 1
      statusBadge = `${ui.err(GLYPH.err)} ${ui.err("revoked")}`
    } else if (r.state === "active") {
      activeCount += 1
      statusBadge = `${ui.ok(GLYPH.dot)} ${ui.ok("active")}`
    } else {
      unlinkedCount += 1
      statusBadge = `${ui.warn(GLYPH.hollow)} ${ui.dim("unlinked")}`
    }

    const line = cols.map((c) => r[c.key].padEnd(c.width)).join("  ")
    console.log(`  ${line}  ${statusBadge}`)
  }

  const parts = [`${rows.length} total`]
  if (activeCount) parts.push(`${activeCount} active`)
  if (unlinkedCount) parts.push(`${unlinkedCount} unlinked`)
  if (revokedCount) parts.push(`${revokedCount} revoked`)
  console.log(`\n  ${ui.muted(parts.join(" · "))}`)
  if (unlinkedCount > 0) {
    console.log(`  ${ui.dim("Unlinked keys are waiting for OTP/passphrase verification and cannot access banking routes yet.")}`)
    console.log(`  ${ui.dim("Remove stale unlinked keys with: npm run auth -- --prune [hours]")}`)
  }
  if (revokedCount > 0) {
    console.log(`  ${ui.dim("Delete revoked keys with: npm run auth -- --delete <id> or --prune-revoked")}`)
  }
  console.log()

  if (rl) await waitPrompt(rl)
}

async function revokeTokenFlow(rl) {
  clearScreen()
  header("Revoke or delete key")
  stepHeading(null, null, "Revoke or delete an API key")

  const tokens = loadConfig().callerTokens || []
  if (tokens.length === 0) {
    noteInfo("No API keys found.")
    endRail()
    await waitPrompt(rl)
    return
  }

  for (const t of tokens.slice(0, 12)) {
    const acc = t.account || t.accounts?.[t.provider] || {}
    const isLinked = Boolean(acc.token || acc.accessToken)
    const label = t.name || "unnamed"
    const prov = (t.provider || "—").toUpperCase()
    const state = t.revokedAt
      ? ui.err("revoked")
      : isLinked
        ? ui.ok("active")
        : ui.dim("unlinked")
    console.log(`${rail()}${ui.muted(t.id)}  ${label.padEnd(20)} ${ui.dim(prov.padEnd(9))} ${state}`)
  }
  if (tokens.length > 12) {
    noteInfo(`... and ${tokens.length - 12} more (use option 3 or --list to see all)`)
  }
  console.log(rail().trimEnd())

  let idx = -1
  while (true) {
    const id = (await ask(rl, "Token ID or prefix", { hint: "(Enter to cancel)" })).trim()
    if (!id) {
      endRail()
      return
    }

    idx = tokens.findIndex((t) => t.id === id || t.prefix === id)
    if (idx === -1) {
      noteErr(`No key matching '${id}'. Try again or press Enter to cancel.`)
      continue
    }
    break
  }

  const target = tokens[idx]
  if (!target.revokedAt) {
    target.revokedAt = Date.now()
    saveConfig({ callerTokens: tokens })
    noteOk(`Revoked ${target.name} (${target.id})`)
  } else {
    noteWarn(`'${target.name}' is already revoked.`)
  }

  const confirm = (await ask(rl, "Delete permanently?", { hint: "[y/N]" })).trim().toLowerCase()
  if (confirm === "y" || confirm === "yes") {
    const remaining = tokens.filter((_, i) => i !== idx)
    saveConfig({ callerTokens: remaining })
    endRail(`${ui.ok(GLYPH.ok)}  Deleted ${ui.bold(target.name)} ${ui.muted(`(${target.id})`)}`)
  } else {
    endRail(`${ui.muted("Kept as revoked.")}`)
  }
  await waitPrompt(rl)
}

function deleteRevokedToken(id) {
  header("Delete revoked key")
  if (!id) {
    console.error(`  ${ui.err(`${GLYPH.err}  Usage: npm run auth -- --delete <id|prefix>`)}\n`)
    process.exit(1)
  }
  const tokens = loadConfig().callerTokens || []
  const idx = tokens.findIndex((t) => t.id === id || t.prefix === id)
  if (idx === -1) {
    console.error(`  ${ui.err(`${GLYPH.err}  No key matching '${id}'.`)}\n`)
    process.exit(1)
  }
  const target = tokens[idx]
  if (!target.revokedAt) {
    console.error(`  ${ui.err(`${GLYPH.err}  '${target.name}' (${target.id}) is not revoked. Revoke it first before deleting.`)}\n`)
    process.exit(1)
  }
  const kept = tokens.filter((_, i) => i !== idx)
  saveConfig({ callerTokens: kept })
  console.log(`  ${ui.ok(GLYPH.ok)}  Deleted ${ui.bold(target.name)} ${ui.muted(`(${target.id})`)}. ${kept.length} remaining.\n`)
}

function pruneRevokedTokens() {
  header("Prune revoked keys")
  const tokens = loadConfig().callerTokens || []
  const kept = tokens.filter((t) => !t.revokedAt)
  const removed = tokens.length - kept.length
  if (removed > 0) saveConfig({ callerTokens: kept })
  console.log(`  ${ui.ok(GLYPH.ok)}  Deleted ${removed} revoked key${removed === 1 ? "" : "s"}. ${kept.length} remaining.\n`)
}

function pruneUnlinkedTokens(maxAgeHours = 24) {
  header("Prune unlinked keys")
  const tokens = loadConfig().callerTokens || []
  const cutoffMs = maxAgeHours <= 0 ? Infinity : Date.now() - maxAgeHours * 3_600_000
  const kept = []
  let removed = 0

  for (const t of tokens) {
    const acc = t.account || t.accounts?.[t.provider] || {}
    const isLinked = Boolean(acc.token || acc.accessToken)
    const isRevoked = Boolean(t.revokedAt)
    const createdAt = Number(t.createdAt) || 0
    if (!isLinked && !isRevoked && createdAt <= cutoffMs) {
      removed += 1
    } else {
      kept.push(t)
    }
  }

  if (removed > 0) saveConfig({ callerTokens: kept })
  const ageLabel = maxAgeHours <= 0 ? "all ages" : `older than ${maxAgeHours}h`
  console.log(`  ${ui.ok(GLYPH.ok)}  Removed ${removed} unlinked key${removed === 1 ? "" : "s"} (${ageLabel}). ${kept.length} remaining.\n`)
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2)

  if (args.includes("--version") || args.includes("-v")) {
    console.log(`bergd-auth v${APP_VERSION}`)
    process.exit(0)
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`bergd-auth v${APP_VERSION}

Usage:
  bergd-auth [options]

Options:
  --list              List active, unlinked, and revoked API keys
  --delete <id>       Permanently delete a revoked key by ID
  --prune-revoked     Permanently delete all revoked keys
  --prune [hours]     Remove unlinked keys older than N hours (default: 24, 0 = all)
  -v, --version       Print version and exit
  -h, --help          Print help and exit`)
    process.exit(0)
  }

  if (args.includes("--list")) {
    await listTokensFlow(null, { showHeader: true })
    process.exit(0)
  }

  if (args.includes("--prune-revoked")) {
    pruneRevokedTokens()
    process.exit(0)
  }

  const deleteIdx = args.findIndex((a) => a === "--delete" || a.startsWith("--delete="))
  if (deleteIdx !== -1) {
    const arg = args[deleteIdx]
    const id = arg.includes("=") ? arg.split("=")[1] : args[deleteIdx + 1]
    deleteRevokedToken((id || "").trim())
    process.exit(0)
  }

  const pruneIdx = args.findIndex((a) => a === "--prune" || a.startsWith("--prune="))
  if (pruneIdx !== -1) {
    const arg = args[pruneIdx]
    const rawVal = arg.includes("=") ? arg.split("=")[1] : args[pruneIdx + 1]
    const parsed = rawVal !== undefined && rawVal !== "" ? Number(rawVal) : 24
    const hours = Number.isFinite(parsed) && parsed >= 0 ? parsed : 24
    pruneUnlinkedTokens(hours)
    process.exit(0)
  }

  const rl = readline.createInterface({ input, output })

  try {
    while (true) {
      clearScreen()
      header("Account setup")

      console.log(`  ${ui.accent("1")}  Connect Telebirr   ${ui.muted("SMS OTP")}`)
      console.log(`  ${ui.accent("2")}  Connect CBE        ${ui.muted("PIN · 2FA")}`)
      console.log(`  ${ui.accent("3")}  List accounts      ${ui.muted("View connected keys")}`)
      console.log(`  ${ui.accent("4")}  Revoke / delete    ${ui.muted("Disable or remove key")}`)
      console.log(hr(42))
      console.log(`  ${ui.muted("0")}  ${ui.dim("Exit")}\n`)

      const choice = (await ask(rl, "Choose", { hint: "[1-4]", indent: false })).trim().toLowerCase()

      if (choice === "1") {
        await telebirrOtpSignup(rl)
      } else if (choice === "2") {
        await cbeOtpSignup(rl)
      } else if (choice === "3") {
        await listTokensFlow(rl)
      } else if (choice === "4") {
        await revokeTokenFlow(rl)
      } else if (choice === "0" || choice === "q" || choice === "exit") {
        clearScreen()
        console.log(`\n  ${ui.muted("Done.")}\n`)
        break
      } else {
        console.log(`\n  ${ui.warn(`${GLYPH.warn}  Enter 1–4, or 0 to exit.`)}`)
        await waitPrompt(rl)
      }
    }
  } catch (err) {
    if (isCancelledInputError(err)) {
      console.log(`\n  ${ui.muted("Cancelled.")}\n`)
      process.exitCode = 130
    } else {
      throw err
    }
  } finally {
    rl.close()
  }
}

main().catch((err) => {
  console.error(`\n  ${ui.err(`${GLYPH.err}  ${err.message}`)}\n`)
  process.exit(1)
})
