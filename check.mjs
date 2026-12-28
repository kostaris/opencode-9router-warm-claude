// node check.mjs
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { claudeTarget, servedModel } from "./index.js"

const PROMPT = "keep warm"
const TARGET = "cc/claude-test(medium)"
const root = await mkdtemp(join(tmpdir(), "9router-warm-claude-"))
// Stands in for `opencode debug config`, which the plugin runs through process.execPath.
const cli = join(root, "opencode")
const output = join(root, "config.json")
await writeFile(cli, `#!/bin/sh\n[ "$*" = "debug config" ] && cat '${output}'\n`, { mode: 0o755 })
process.execPath = cli
const config = (...documents) => writeFile(output, JSON.stringify(documents.map((info) => ({ type: "document", info }))))
// Later layers override earlier ones; documents without `warming` don't.
await config({ warming: { prompt: "global" } }, { warming: { prompt: PROMPT } }, {})

const now = Date.now()
const at = (minutes) => new Date(now + minutes * 60_000).toISOString()
const fresh = () => ({
  "/api/combos": { combos: [{ name: "Top", models: ["Nested", "cc/claude-test(low)"] }, { name: "Nested", models: ["cx/gpt-test", TARGET] }] },
  "/api/providers": { connections: [
    { id: "g", provider: "codex", isActive: true, testStatus: "active" },
    { id: "c", provider: "claude", isActive: true, testStatus: "active" },
  ] },
  "/api/models/disabled": { disabled: {} },
  "/api/settings": { comboStrategy: "fallback" },
  "/api/usage/g": { quotas: { weekly: { remaining: 0, resetAt: at(60) } } },
  "/api/usage/c": { quotas: { weekly: { remaining: 10 } } },
})

// Routing forecast
const route = (change = () => {}, model = "claude-test") => {
  const data = fresh()
  change(data)
  return claudeTarget("Top", model, async (path) => data[path], now)
}
const claude = (data) => data["/api/providers"].connections[1]
assert.equal(await route(), TARGET)
assert.equal(await route((d) => { d["/api/providers"].connections[0].isActive = false }), TARGET)
assert.equal(await route((d) => { d["/api/models/disabled"].disabled.cx = ["gpt-test"]; d["/api/usage/g"] = {} }), TARGET)
assert.equal(await route((d) => { claude(d)["modelLock_claude-test(medium)"] = at(60) }), "cc/claude-test(low)")
await assert.rejects(route(undefined, "claude-other"), /may serve the next prompt/)
await assert.rejects(route((d) => { d["/api/usage/g"].quotas.weekly.resetAt = at(5) }), /gpt-test may serve/)
await assert.rejects(route((d) => { d["/api/usage/g"] = { quotas: { weekly: { remaining: 50 } } } }), /gpt-test may serve/)
await assert.rejects(route((d) => { claude(d).modelLock___all = at(5) }), /may serve the next prompt/)
await assert.rejects(route((d) => { d["/api/usage/c"].quotas.weekly = { remaining: 0, resetAt: at(60) } }), /no available entry/)
await assert.rejects(route((d) => { d["/api/settings"].comboStrategies = { Nested: { fallbackStrategy: "round-robin" } } }), /unsupported routing/)

// Reply parsing
const sse = (...events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""))
assert.equal(await servedModel(sse({ model: "claude-test(low)" })), "claude-test")
assert.equal(await servedModel(sse({ text: '"model":"claude-fake"' }, { model: "gpt-test" })), "gpt-test")
assert.equal(await servedModel(sse({ text: "none" })), undefined)

// Hooks
const hooks = {}
let warm
const restarts = []
const cleanup = await plugin.setup({ options: { enabled: true, apiKey: "warm-key", dashboardToken: "cli-token" }, location: { directory: root },
  command: { transform: async (fn) => fn({ add: (command) => { warm = command } }) },
  session: { hook: async (name, fn) => { hooks[name] = fn }, generate: async (input) => { restarts.push(input) } } })
const run = (text, sessionID = "s") => warm.execute({ sessionID, prompt: { text } })
const request = async (kind, content, { sessionID = "s", providerID = "9router" } = {}) => {
  const event = { kind, sessionID, model: { providerID, id: "Top" }, request: new Request("http://router.test:1234/v1/chat/completions", {
    method: "POST", headers: { authorization: "Bearer normal-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "Top", tools: [`${kind}-tool`], messages: [{ role: "user", content }] }) }) }
  const original = event.request
  await hooks["http.request"](event)
  return Object.assign(event, { untouched: event.request === original && !event.response })
}
const reply = async (event, model) => {
  hooks["http.response"]({ ...event, response: sse({ model }) })
  await new Promise((resolve) => setTimeout(resolve, 5))
}
const skipped = async (event, reason) => {
  assert.equal(event.response?.status, 400)
  assert.match((await event.response.json()).error.message, reason)
}
const realFetch = globalThis.fetch
let data = fresh()
globalThis.fetch = async (url, init) => {
  assert.equal(new URL(url).origin, "http://router.test:1234")
  assert.equal(init.headers["x-9r-cli-token"], "cli-token")
  return data ? Response.json(data[new URL(url).pathname]) : new Response(null, { status: 401 })
}
try {
  const first = await request("primary", PROMPT) // The warming text typed as normal chat.
  assert.ok(first.untouched)
  await skipped(await request("generate", PROMPT), /last reply was not from Claude/)
  await reply(first, "claude-test")

  for (const content of [PROMPT, [{ type: "text", text: PROMPT }]]) {
    const ping = await request("generate", content)
    assert.equal(ping.response, undefined)
    assert.equal(ping.request.headers.get("authorization"), "Bearer warm-key")
    assert.deepEqual(await ping.request.json(), { model: TARGET, tools: ["primary-tool"], messages: [{ role: "user", content }] })
  }
  assert.ok((await request("generate", "keep")).untouched) // Other background calls pass through.
  assert.ok((await request("generate", PROMPT, { providerID: "other" })).untouched)
  await skipped(await request("generate", PROMPT, { sessionID: "other" }), /last reply was not from Claude/)

  data = undefined
  await skipped(await request("generate", PROMPT), /returned 401/)
  data = fresh()

  // Unreadable config: warn without quoting it, and keep routing pings with the last good prompt.
  const realWarn = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  await writeFile(output, "secret-not-json")
  assert.equal((await request("generate", PROMPT)).request.headers.get("authorization"), "Bearer warm-key")
  await config({ warming: true })
  assert.ok((await request("generate", PROMPT)).untouched)
  console.warn = realWarn
  assert.match(warnings[0], /cannot read the config/)
  assert.doesNotMatch(warnings[0], /secret/)
  assert.match(warnings[1], /set warming\.prompt/)
  await config({ warming: { prompt: PROMPT } })

  const second = await request("primary", "hello")
  await reply(first, "claude-test") // A late reply to the older request must not count.
  await skipped(await request("generate", PROMPT), /last reply was not from Claude/)
  await reply(second, "gpt-test")
  await skipped(await request("generate", PROMPT), /last reply was not from Claude/)

  // /warm
  await assert.rejects(run("1h"), /answered by Claude first/)
  await reply(await request("primary", "hello"), "claude-test")
  for (const bad of ["", "0m", "1d", "soon"]) await assert.rejects(run(bad), /usage/)
  await config({ warming: { prompt: PROMPT, duration: "900000 millis", interval: "285000 millis" } })
  const restart = await request("generate", "[warm-restart] Reply with exactly: OK")
  assert.equal(restart.request.headers.get("authorization"), "Bearer warm-key") // Routed like a warming ping.

  const real = { now: Date.now, setTimeout, clearTimeout }
  let clock = now
  let timer
  Date.now = () => clock
  // Only /warm's timers are faked; the config read spawns a process with its own.
  globalThis.setTimeout = (fn, ms, ...rest) => (ms > 10_000 ? (timer = { fn, ms }) : real.setTimeout(fn, ms, ...rest))
  globalThis.clearTimeout = (id) => (id && id === timer ? (timer = undefined) : real.clearTimeout(id))
  const fire = () => {
    const { fn, ms } = timer
    timer = undefined
    clock += ms
    fn()
  }
  try {
    for (const time of ["1h", "5h"]) { // 5h is capped to 1h.
      const start = clock
      restarts.length = 0
      await run(time)
      const at = [0]
      while (timer) { fire(); at.push((clock - start) / 60_000) }
      assert.deepEqual(at, [0, 19, 38, 45])
      assert.equal(restarts.length, 4)
    }
    await run("10m") // Shorter than one window: a single restart.
    assert.equal(timer, undefined)
    await run("1h")
    await run("off")
    assert.equal(timer, undefined)
    await run("1h")
    await request("primary", "next message")
    assert.equal(timer, undefined)
    await reply(await request("primary", "hello"), "claude-test")
    await run("1h")
    cleanup()
    assert.equal(timer, undefined)
  } finally {
    Date.now = real.now
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout })
  }
} finally {
  globalThis.fetch = realFetch
  await rm(root, { recursive: true, force: true })
}
console.log("9router-warm-claude checks passed")
