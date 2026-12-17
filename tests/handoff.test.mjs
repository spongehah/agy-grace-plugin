import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const linux = process.platform === "linux" && globalThis.Bun ? test : test.skip

linux("a new host takes over the plugin port after the old host drains", { timeout: 14000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "grace-handoff-"))
  try {
    // The plugin owns a process-lifetime listener. Both servers exit with this child.
    execFileSync(process.execPath, ["--eval", `
      import assert from "node:assert/strict"
      const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("old") })
      const port = old.port
      const { default: plugin } = await import("./index.mjs")
      const graceSession = "a".repeat(64)
      const start = plugin.server({ directory: process.env.HOME }, { graceSession, port })
      // Keep the old service alive longer than the former 8 x 200 ms retry budget.
      const release = Bun.sleep(2300).then(async () => {
        await old.stop(true)
        return Date.now() + 6000
      })
      const [, deadline] = await Promise.all([start, release])
      while (Date.now() < deadline) {
        const res = await fetch("http://127.0.0.1:" + port + "/api/capabilities", {
          headers: { "X-Grace-Session": graceSession }, proxy: null, signal: AbortSignal.timeout(500),
        }).catch(() => null)
        if (res) {
          assert.equal(res.status, 200)
          assert.deepEqual(await res.json(), { admin: true })
          process.exit(0)
        }
        await Bun.sleep(100)
      }
      assert.fail("plugin did not acquire the released port")
    `], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { HOME: directory, XDG_CONFIG_HOME: directory },
      timeout: 11000, killSignal: "SIGKILL",
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
