import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { claudeTarget, responseModel } from "./index.js"

const PROMPT = "Do nothing. Say nothing."
const directory = await mkdtemp(join(tmpdir(), "9router-warming-test-"))
const config = join(directory, "opencode.json")
const setPrompt = (prompt) => writeFile(config, JSON.stringify({ warming: { prompt } }))
await setPrompt(PROMPT)
const hooks = {}
await plugin.setup({ options: { enabled: true, apiKey: "scoped-model-key", dashboardToken: "cli-token" }, location: { directory },
  session: { hook: async (name, fn) => { hooks[name] = fn } } })
const endpoint = "http://router.test:1234/v1/chat/completions"
const event = (kind, content = "normal prompt", sessionID = "s") => ({
  kind, sessionID, model: { providerID: "9router", id: "Top" },
  request: new Request(endpoint, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer normal-key" },
    body: JSON.stringify({ model: "Top", messages: [{ role: "user", content }] }) }),
})
// Mirror the OpenCode transport: an explicit response short-circuits dispatch.
const blockedLocally = async (e, reason) => {
  const original = e.request
  await hooks["http.request"](e)
  assert.equal(e.request, original)
  assert.equal(e.response?.status, 400)
  assert.match((await e.response.json()).error.message, reason)
}
const primary = event("primary")
await hooks["http.request"](primary)
const latest = event("primary")
await hooks["http.request"](latest)
assert.equal(latest.request.headers.get("authorization"), "Bearer normal-key")
const respond = (e, model) => hooks["http.response"]({ ...e, response: Response.json({ model }) })
respond(primary, "claude-test") // Exact but stale response from the same session.
respond(latest, "gpt-test")
await new Promise(setImmediate)
await blockedLocally(event("generate", PROMPT), /no matching Claude request/)
const other = event("primary", "text", "other")
await hooks["http.request"](other)
respond(other, "claude-test")
await new Promise(setImmediate)
await blockedLocally(event("generate", PROMPT), /no matching Claude request/)
await blockedLocally(event("generate", "ordinary transient request"), /not an exact configured warming request/)
await blockedLocally(event("generate", "Do nothing."), /not an exact configured warming request/)
await setPrompt("Custom keep-alive")
await blockedLocally(event("generate", PROMPT), /not an exact configured warming request/)
await blockedLocally(event("generate", "Custom keep-alive"), /no matching Claude request/)
await setPrompt(undefined)
await blockedLocally(event("generate", PROMPT), /not an exact configured warming request/)
await setPrompt(PROMPT)
for (const text of [PROMPT, "Do nothing."]) {
  const normal = event("primary", text)
  await hooks["http.request"](normal)
  assert.equal(normal.response, undefined)
  assert.equal(normal.request.headers.get("authorization"), "Bearer normal-key")
}
const otherProvider = event("generate", PROMPT)
otherProvider.model.providerID = "other"
await hooks["http.request"](otherProvider)
assert.equal(otherProvider.response, undefined)

const now = Date.parse("2026-01-01T00:00:00Z")
const data = {
  "/api/combos": { combos: [{ name: "Top", models: ["Nested", "cc/claude-test(low)"] }, { name: "Nested", models: ["cx/gpt-test", "cc/claude-test(medium)"] }] },
  "/api/providers": { connections: [
    { id: "g", provider: "codex", isActive: false, testStatus: "active" },
    { id: "c", provider: "claude", isActive: true, testStatus: "active" },
  ] },
  "/api/models/disabled": { disabled: {} },
  "/api/settings": { comboStrategy: "fallback" },
  "/api/usage/g": { quotas: { weekly: { remaining: 0, resetAt: "2026-01-01T00:16:00Z" } } },
  "/api/usage/c": { quotas: { weekly: { remaining: 10 } } },
}
const route = (model = "claude-test") => claudeTarget("Top", model, async (path) => data[path], now)
const expect = (target) => route().then((actual) => assert.equal(actual, target))
const target = "cc/claude-test(medium)"
await expect(target)
assert.equal(await route("claude-other"), undefined)
data["/api/providers"].connections[0].isActive = true
await expect(target)
data["/api/usage/g"].quotas.weekly.resetAt = "2026-01-01T00:15:00Z"
await expect(undefined)
data["/api/usage/g"] = { quotas: {} }
await expect(undefined)
data["/api/models/disabled"].disabled.cx = ["gpt-test"]
await expect(target)
data["/api/settings"].comboStrategies = { Nested: { fallbackStrategy: "round-robin" } }
await assert.rejects(route(), /unsupported combo/)
delete data["/api/settings"].comboStrategies
data["/api/usage/c"].quotas.weekly.remaining = 0
await expect(undefined)
data["/api/usage/c"].quotas.weekly.remaining = 10
data["/api/providers"].connections[1].modelLock___all = "2026-01-01T00:05:00Z"
await expect(undefined)
assert.equal(responseModel('data: {"model":"claude-test(low)"}'), "claude-test")
assert.equal(responseModel('data: {"choices":[{"text":"claude-test"}]}'), undefined)
assert.equal(responseModel("data: [DONE]"), undefined)

const eligible = event("primary")
await hooks["http.request"](eligible)
respond(eligible, "claude-test")
await new Promise(setImmediate)
delete data["/api/providers"].connections[1].modelLock___all
const paths = []
const fetchOriginal = globalThis.fetch
try {
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname
    paths.push(path)
    assert.equal(init.headers["x-9r-cli-token"], "cli-token")
    assert.equal(Object.keys(init.headers).length, 1)
    assert.ok(Object.hasOwn(data, path), path)
    return Response.json(data[path])
  }
  const ping = event("generate", PROMPT)
  await hooks["http.request"](ping)
  assert.equal(ping.request.headers.get("authorization"), "Bearer scoped-model-key")
  assert.equal(ping.request.headers.get("x-9r-cli-token"), null)
  const pingBody = await ping.request.json()
  assert.equal(pingBody.model, target)
  assert.equal(pingBody.messages.at(-1).content, PROMPT)
  assert.equal(paths.length, 5) // Routing metadata and Claude quota only.
  const gpt = event("primary", PROMPT)
  await hooks["http.request"](gpt)
  respond(gpt, "gpt-6.2-sol(medium)")
  respond(eligible, "claude-test") // Out-of-order Claude response cannot rearm warming.
  await new Promise(setImmediate)
  await blockedLocally(event("generate", PROMPT), /no matching Claude request/)
  assert.equal(paths.length, 5)
  const again = event("primary")
  await hooks["http.request"](again)
  respond(again, "claude-test")
  await new Promise(setImmediate)
  const blocked = event("generate", PROMPT)
  globalThis.fetch = async () => new Response(null, { status: 401 })
  await blockedLocally(blocked, /unable to verify warming route/)
  assert.equal(blocked.request.headers.get("authorization"), "Bearer normal-key")
} finally {
  globalThis.fetch = fetchOriginal
  await rm(directory, { recursive: true, force: true })
}
assert.equal(plugin.id, "9router-warm-claude")
console.log("9router-warm-claude checks passed")
