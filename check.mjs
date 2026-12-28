// node check.mjs
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { claudeTarget, servedModel } from "./index.js"

const PROMPT = "keep warm"
const TARGET = "cc/claude-test(medium)"
const root = await mkdtemp(join(tmpdir(), "9router-warm-claude-"))
await mkdir(join(root, "opencode"))
await writeFile(join(root, "opencode", "opencode.json"), JSON.stringify({ warming: { prompt: PROMPT } }))
process.env.XDG_CONFIG_HOME = root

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

// Setup fails loudly when the prompt is missing
process.env.XDG_CONFIG_HOME = join(root, "missing")
await assert.rejects(plugin.setup({ options: { enabled: true } }), /cannot read .*opencode\.json.*ENOENT/)
await mkdir(join(root, "empty", "opencode"), { recursive: true })
await writeFile(join(root, "empty", "opencode", "opencode.json"), '{"warming":true}')
process.env.XDG_CONFIG_HOME = join(root, "empty")
await assert.rejects(plugin.setup({ options: { enabled: true } }), /set warming\.prompt/)
process.env.XDG_CONFIG_HOME = root

// Hooks
const hooks = {}
await plugin.setup({ options: { enabled: true, apiKey: "warm-key", dashboardToken: "cli-token" },
  session: { hook: async (name, fn) => { hooks[name] = fn } } })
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

  // Config broken after startup: warn, and keep routing pings with the last good prompt.
  const realWarn = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  await writeFile(join(root, "opencode", "opencode.json"), '{"warming":{},}')
  assert.equal((await request("generate", PROMPT)).request.headers.get("authorization"), "Bearer warm-key")
  console.warn = realWarn
  assert.match(warnings[0], /cannot read .*opencode\.json/)
  await writeFile(join(root, "opencode", "opencode.json"), JSON.stringify({ warming: { prompt: PROMPT } }))

  const second = await request("primary", "hello")
  await reply(first, "claude-test") // A late reply to the older request must not count.
  await skipped(await request("generate", PROMPT), /last reply was not from Claude/)
  await reply(second, "gpt-test")
  await skipped(await request("generate", PROMPT), /last reply was not from Claude/)
} finally {
  globalThis.fetch = realFetch
  await rm(root, { recursive: true, force: true })
}
console.log("9router-warm-claude checks passed")
