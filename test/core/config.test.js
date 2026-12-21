import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { loadConfig, saveConfig, clearConfigCache, configFilePath, loadEnv } from "../../src/core/config.js"

let tmpConfigPath

test.before(() => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-cfg-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfigPath, JSON.stringify({ providers: { telebirr: {}, cbe: {} } }))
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

test("config: loads defaults and provider structures", () => {
  const cfg = loadConfig()
  assert.ok(cfg.providers, "Should have providers dict")
  assert.ok(cfg.providers.telebirr, "Should have providers.telebirr")
  assert.ok(cfg.providers.cbe, "Should have providers.cbe")
})

test("config: configFilePath prioritizes BERGD_CONFIG_PATH unconditionally", () => {
  const resolved = configFilePath()
  assert.equal(resolved, path.resolve(tmpConfigPath))
})

test("config: persists provider-specific settings", () => {
  saveConfig({ accessToken: "cbe_token_test_123", accountNumber: "1000123456789" }, "cbe")
  const saved = loadConfig()
  assert.equal(saved.providers.cbe.accessToken, "cbe_token_test_123")
  assert.equal(saved.providers.cbe.accountNumber, "1000123456789")

  saveConfig({ token: "telebirr_token_test_456" }, "telebirr")
  const updated = loadConfig()
  assert.equal(updated.providers.telebirr.token, "telebirr_token_test_456")
  assert.equal(updated.token, "telebirr_token_test_456", "Root token preserved for backward compatibility")
})

test("config: loads .env variables into process.env", () => {
  const tmpEnv = path.join(os.tmpdir(), `test-${Date.now()}-${Math.random().toString(36).slice(2)}.env`)
  try {
    fs.writeFileSync(tmpEnv, "TEST_BERGD_KEY=sample_secret_value\n")
    loadEnv(tmpEnv)
    assert.equal(process.env.TEST_BERGD_KEY, "sample_secret_value")
  } finally {
    try {
      if (fs.existsSync(tmpEnv)) fs.unlinkSync(tmpEnv)
    } catch {}
    delete process.env.TEST_BERGD_KEY
  }
})
