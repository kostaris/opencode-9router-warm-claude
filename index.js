import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

// OpenCode 2.6.7 has no warming flag. Only match the configured prompt on transient generation.
export async function readWarmingPrompt(directory) {
  const config = JSON.parse(await readFile(join(directory, "opencode.json"), "utf8"))
  const prompt = config.warming?.prompt
  return typeof prompt === "string" && prompt.trim() ? prompt : undefined
}

const BASE = "http://router.test:1234"
const ENDPOINT = `${BASE}/v1/chat/completions`
const HORIZON = 15 * 60_000
const REQUEST_ID = "x-opencode-9router-warm-claude-request-id"
const PROVIDERS = new Map([["cc", "claude"], ["cx", "codex"], ["ag", "antigravity"]])
const baseModel = (model) => model.replace(/\([^()]+\)$/, "")

// ponytail: forecast ordered fallback from a live snapshot, not an atomic
// reservation. Strict dispatch for the ping itself comes from the direct cc/ target.
export async function claudeTarget(combo, observed, get, now = Date.now()) {
  const [c, p, d, s] = await Promise.all(
    ["/api/combos", "/api/providers", "/api/models/disabled", "/api/settings"].map(get),
  )
  const combos = new Map(c.combos.map(({ name, models }) => [name, models]))
  if (!combos.has(combo) || !Array.isArray(p.connections) || !d.disabled) return
  const quotas = new Map()
  async function* entries(name, path = []) {
    if (!combos.has(name)) { yield name; return }
    if (path.includes(name) || (s.comboStrategies?.[name]?.fallbackStrategy ?? s.comboStrategy) !== "fallback") {
      throw new Error("unsupported combo routing")
    }
    for (const entry of combos.get(name)) yield* entries(entry, [...path, name])
  }
  for await (const entry of entries(combo)) {
    const slash = entry.indexOf("/")
    const alias = entry.slice(0, slash)
    const provider = PROVIDERS.get(alias)
    if (!provider) return
    const model = entry.slice(slash + 1)
    const bare = baseModel(model)
    if (d.disabled[alias]?.some((id) => id === model || id === bare)) continue
    const matching = provider === "claude" && bare === observed
    let eligible = false
    let uncertain = false
    for (const conn of p.connections.filter((x) => x.provider === provider)) {
      if (conn.isActive === false) continue
      if (conn.isActive !== true || !conn.id) return
      const locks = [conn[`modelLock_${model}`], conn[`modelLock_${bare}`], conn.modelLock___all, conn.rateLimitedUntil].filter(Boolean).map(Date.parse)
      if (locks.some((t) => !Number.isFinite(t))) return
      if (locks.some((t) => t > now + HORIZON)) continue
      if (!quotas.has(conn.id)) quotas.set(conn.id, await get(`/api/usage/${encodeURIComponent(conn.id)}`))
      const usage = quotas.get(conn.id)
      const windows = Object.entries(usage.quotas ?? {}).filter(([key]) => provider !== "antigravity" || key === bare || key === "gemini_weekly").map(([, value]) => value)
      const remaining = (q) => q.remainingPercentage ?? q.remaining ?? (Number.isFinite(q.total) && q.total > 0 && Number.isFinite(q.used) ? q.total - q.used : undefined)
      if (!usage.message && windows.some((q) => !q.unlimited && remaining(q) === 0 && Date.parse(q.resetAt) > now + HORIZON)) continue
      if (!matching) return // Earlier entry is viable, may recover, or has unknown eligibility.
      if (!usage.message && conn.testStatus === "active" && !locks.some((t) => t > now) && windows.length && windows.every((q) => q.unlimited === true || remaining(q) > 0)) eligible = true
      else uncertain = true
    }
    if (matching && eligible) return entry
    if (uncertain) return
  }
}

function configuredToken(value) {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value) && !value.startsWith("{") ? value : undefined
}

function dashboard(token, signal) {
  return async (path) => {
    const res = await fetch(BASE + path, { headers: { "x-9r-cli-token": token }, redirect: "error", signal })
    if (!res.ok) throw new Error(`9Router ${path} returned ${res.status}`)
    return res.json()
  }
}

export function responseModel(line) {
  if (!line.startsWith("data:")) return
  const text = line.slice(5).trim()
  if (text === "[DONE]") return
  const { model } = JSON.parse(text)
  if (typeof model === "string") return baseModel(model)
}

async function readModel(response) {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const { model } = await response.json()
    return typeof model === "string" ? baseModel(model) : undefined
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      pending += value
      const lines = pending.split("\n")
      pending = lines.pop()
      for (const line of lines) {
        const model = responseModel(line)
        if (model) return model
      }
      if (pending.length > 256_000) return
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function textOnly(message) {
  return !message.images?.length && !message.attachments?.length && !message.experimental_attachments?.length &&
    !message.image_url && !message.audio_url && (typeof message.content === "string" || message.content == null ||
      (Array.isArray(message.content) && message.content.every((part) => part?.type === "text")))
}

export default {
  id: "9router-warm-claude",
  async setup(ctx) {
    if (ctx.options?.enabled !== true) return
    const apiKey = configuredToken(ctx.options.apiKey)
    const dashboardToken = configuredToken(ctx.options.dashboardToken)
    const served = new Map()
    const trace = (sessionID, action, requestID, fields = {}) => {
      console.info("[9router-warm-claude]", JSON.stringify({ sessionID, action, requestID, ...fields }))
    }
    const matchesRouter = (event) => event.model.providerID === "9router" && event.request.url === ENDPOINT
    await ctx.session.hook("http.response", (event) => {
      if (!matchesRouter(event) || event.kind !== "primary" || !event.response.ok) return
      const state = served.get(event.sessionID)
      if (!state || state.id !== event.request.headers.get(REQUEST_ID)) return
      // Read only the model metadata, without delaying the primary response.
      try {
        void readModel(event.response.clone()).then((model) => {
          if (model?.startsWith("claude-")) state.model = model
          trace(event.sessionID, "primary-response", state.id, { family: state.model ? "claude" : model ? "other" : "unknown" })
        }).catch(() => {})
      } catch { /* An unreadable response cannot arm warming. */ }
    })
    await ctx.session.hook("http.request", async (event) => {
      const { sessionID, request } = event
      if (event.kind === "primary") {
        served.delete(sessionID)
        if (!matchesRouter(event)) return
        const now = Date.now()
        for (const [id, state] of served) if (now - state.startedAt >= HORIZON) served.delete(id)
        try {
          const id = randomUUID()
          request.headers.set(REQUEST_ID, id)
          served.set(sessionID, { id, combo: event.model.id, startedAt: now })
          trace(sessionID, "primary-pass", id)
        } catch { /* Never block a primary request because warming cannot track it. */ }
        return
      }
      if (event.kind !== "generate" || event.model.providerID !== "9router") return
      // OpenCode 2.6.7 does not distinguish warming from other transient calls.
      // Reject unrecognized 9Router generates locally instead of sending them to the combo.
      const primaryID = served.get(sessionID)?.id
      const requestID = randomUUID()
      const skip = (message) => {
        event.response = Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 })
        trace(sessionID, "generate-block", requestID, { primaryID, reason: message })
      }
      try {
        if (!matchesRouter(event) || request.method !== "POST" || !request.headers.get("content-type")?.includes("application/json")) {
          return skip("9router-warm-claude: unsupported transient request")
        }
        const body = await request.clone().json()
        const last = Array.isArray(body?.messages) ? body.messages.at(-1) : undefined
        const content = Array.isArray(last?.content) && last.content.every((part) => part?.type === "text" && typeof part.text === "string")
          ? last.content.map((part) => part.text).join("") : last?.content
        const prompt = await readWarmingPrompt(ctx.location.directory)
        if (last?.role !== "user" || !prompt || content !== prompt || !body.messages.every(textOnly)) {
          return skip("9router-warm-claude: not an exact configured warming request")
        }
        const state = served.get(sessionID)
        const current = () => state?.model && state.combo === body.model && served.get(sessionID) === state &&
          Date.now() - state.startedAt < HORIZON
        if (!current()) return skip("9router-warm-claude: no matching Claude request")
        if (!apiKey || !dashboardToken) return skip("9router-warm-claude: warming credentials not configured")
        const get = dashboard(dashboardToken, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]))
        const model = await claudeTarget(body.model, state.model, get)
        if (!model || !current() || request.signal.aborted) return skip("9router-warm-claude: no eligible matching Claude route")
        const headers = new Headers(request.headers)
        headers.delete("content-length")
        headers.delete("x-api-key")
        headers.set("authorization", `Bearer ${apiKey}`)
        headers.set(REQUEST_ID, requestID)
        event.request = new Request(ENDPOINT, {
          method: "POST", headers, body: JSON.stringify({ ...body, model }), signal: request.signal, redirect: "error",
        })
        trace(sessionID, "generate-direct-claude", requestID, { primaryID, model })
      } catch {
        skip("9router-warm-claude: unable to verify warming route")
      }
    })
  },
}
