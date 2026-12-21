import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import os from "node:os"
import fs from "node:fs"
import { resolveStableDeviceId } from "../../src/providers/telebirr/client.js"
import { APP_VERSION } from "../../src/core/utils.js"

const execFileAsync = promisify(execFile)
const CLI_PATH = path.resolve(process.cwd(), "bin/auth.js")
const SERVER_ENTRY = path.resolve(process.cwd(), "index.js")

test("cli: --list prints active, unlinked, and revoked accounts in one table", async () => {
  const tmpConfig = path.join(os.tmpdir(), `test-cli-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfig, JSON.stringify({
    callerTokens: [
      { id: "ct_active_1", name: "pos-active", provider: "telebirr", phone: "251911223344", account: { token: "tb_live" } },
      { id: "ct_unit_test", name: "test-token", provider: "telebirr", phone: "251911223355", account: { phone: "251911223355", deviceId: "dev123" } },
      { id: "ct_revoked_1", name: "old-key", provider: "cbe", phone: "251911000000", revokedAt: Date.now(), account: {} },
    ]
  }))

  const { stdout } = await execFileAsync("node", [CLI_PATH, "--list"], {
    env: { ...process.env, BERGD_CONFIG_PATH: tmpConfig }
  })
  assert.ok(stdout.includes("bergd-api authentication"))
  assert.ok(stdout.includes("ct_active_1"))
  assert.ok(stdout.includes("ct_unit_test"))
  assert.ok(stdout.includes("test-token"))
  assert.ok(stdout.includes("active"))
  assert.ok(stdout.includes("unlinked"))
  assert.ok(stdout.includes("revoked"))
  assert.ok(stdout.includes("3 total · 1 active · 1 unlinked · 1 revoked"))
  assert.ok(stdout.includes("Unlinked keys are waiting for OTP/passphrase verification"))

  try { fs.unlinkSync(tmpConfig) } catch {}
})

test("cli: --prune removes only stale unlinked keys", async () => {
  const tmpConfig = path.join(os.tmpdir(), `test-cli-prune-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const now = Date.now()
  const oldTs = now - 48 * 3_600_000
  fs.writeFileSync(tmpConfig, JSON.stringify({
    callerTokens: [
      { id: "ct_active", name: "active", provider: "telebirr", createdAt: oldTs, account: { token: "tb_live" } },
      { id: "ct_stale", name: "stale-unlinked", provider: "telebirr", createdAt: oldTs, account: {} },
      { id: "ct_fresh", name: "fresh-unlinked", provider: "cbe", createdAt: now, account: {} },
      { id: "ct_revoked", name: "revoked", provider: "cbe", createdAt: oldTs, revokedAt: oldTs, account: {} },
    ]
  }))

  const { stdout } = await execFileAsync("node", [CLI_PATH, "--prune", "24"], {
    env: { ...process.env, BERGD_CONFIG_PATH: tmpConfig }
  })
  assert.ok(stdout.includes("Removed 1 unlinked key"))
  assert.ok(stdout.includes("3 remaining"))

  const saved = JSON.parse(fs.readFileSync(tmpConfig, "utf8"))
  assert.deepEqual(saved.callerTokens.map((t) => t.id), ["ct_active", "ct_fresh", "ct_revoked"])

  try { fs.unlinkSync(tmpConfig) } catch {}
})

test("cli: --delete refuses unrevoked keys and deletes revoked keys", async () => {
  const tmpConfig = path.join(os.tmpdir(), `test-cli-del-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const now = Date.now()
  fs.writeFileSync(tmpConfig, JSON.stringify({
    callerTokens: [
      { id: "ct_live", name: "live-key", provider: "telebirr", createdAt: now, account: { token: "tb_live" } },
      { id: "ct_rev_1", name: "rev-one", provider: "cbe", createdAt: now, revokedAt: now, account: {} },
      { id: "ct_rev_2", name: "rev-two", provider: "telebirr", createdAt: now, revokedAt: now, account: {} },
    ]
  }))

  await assert.rejects(
    execFileAsync("node", [CLI_PATH, "--delete", "ct_live"], {
      env: { ...process.env, BERGD_CONFIG_PATH: tmpConfig }
    }),
    (err) => err.code === 1 && err.stderr.includes("not revoked")
  )

  const { stdout: delOut } = await execFileAsync("node", [CLI_PATH, "--delete", "ct_rev_1"], {
    env: { ...process.env, BERGD_CONFIG_PATH: tmpConfig }
  })
  assert.ok(delOut.includes("Deleted"))
  assert.ok(delOut.includes("ct_rev_1"))

  const { stdout: pruneOut } = await execFileAsync("node", [CLI_PATH, "--prune-revoked"], {
    env: { ...process.env, BERGD_CONFIG_PATH: tmpConfig }
  })
  assert.ok(pruneOut.includes("Deleted 1 revoked key"))

  const saved = JSON.parse(fs.readFileSync(tmpConfig, "utf8"))
  assert.deepEqual(saved.callerTokens.map((t) => t.id), ["ct_live"])

  try { fs.unlinkSync(tmpConfig) } catch {}
})

test("telebirr: resolveStableDeviceId generates and reuses persistent device IDs", () => {
  const randomDev = resolveStableDeviceId(null, {}, {})
  assert.ok(/^[a-f0-9]{16}$/.test(randomDev), "Generated device ID must be 16-char hex")

  const explicit = resolveStableDeviceId("custom_hex_1234", {}, {})
  assert.equal(explicit, "custom_hex_1234")

  const fromProvider = resolveStableDeviceId(null, { deviceId: "prov_dev_5678" }, {})
  assert.equal(fromProvider, "prov_dev_5678")

  const fromRoot = resolveStableDeviceId(null, {}, { deviceId: "root_dev_9999" })
  assert.equal(fromRoot, "root_dev_9999")
})

test("cli: --version prints single-source package version for server and auth CLI", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"))
  assert.equal(APP_VERSION, pkg.version)

  const [{ stdout: authOut }, { stdout: apiOut }] = await Promise.all([
    execFileAsync("node", [CLI_PATH, "--version"]),
    execFileAsync("node", [SERVER_ENTRY, "--version"]),
  ])

  assert.equal(authOut.trim(), `bergd-auth v${pkg.version}`)
  assert.equal(apiOut.trim(), `bergd-api v${pkg.version}`)
})
