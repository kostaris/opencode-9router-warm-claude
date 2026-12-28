import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const CHAT_PATH = "/v1/chat/completions"
const HORIZON = 15 * 60_000 // earlier combo entries must stay unavailable this long
const PROVIDERS = new Map([["cc", "claude"], ["cx", "codex"], ["ag", "antigravity"]])
const baseModel = (model) => model.replace(/\([^()]+\)$/, "")

// ponytail: reads the global opencode.json only. OpenCode gives plugins no config access
// and no warming flag; use the flag instead of the prompt once it exists.
async function warmingPrompt() {
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.json")
  try {
    return JSON.parse(await readFile(file, "utf8")).warming?.prompt
  } catch (error) {
    throw new Error(`9router-warm-claude cannot read ${file} (strict JSON: no comments or trailing commas): ${error.message}`, { cause: error })
  }
}

function lastUserText(body) {
  const last = body?.messages?.at(-1)
  if (last?.role !== "user") return
  return Array.isArray(last.content) ? last.content.map((part) => part.text ?? "").join("") : last.content
}

// The model 9Router reports in its reply. Quotes inside generated text are escaped, so they can't match.
export async function servedModel(response) {
  let text = ""
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    text += chunk
    const model = text.match(/"model":\s*"([^"]+)"/)?.[1]
    if (model) return baseModel(model)
  }
}

// The combo entry that would serve the next prompt, if it is the Claude model that served the last one.
// ponytail: a copy of 9Router's fallback rules; replace with a 9Router "which route?" endpoint if one appears.
export async function claudeTarget(combo, observed, get, now = Date.now()) {
  const [c, p, d, s] = await Promise.all(
    ["/api/combos", "/api/providers", "/api/models/disabled", "/api/settings"].map(get),
  )
  const combos = new Map(c.combos.map(({ name, models }) => [name, models]))
  const flatten = (name, path = []) => {
    if (!combos.has(name)) return [name]
    const strategy = s.comboStrategies?.[name]?.fallbackStrategy ?? s.comboStrategy
    if (strategy !== "fallback" || path.includes(name)) throw new Error(`unsupported routing in ${name}`)
    return combos.get(name).flatMap((entry) => flatten(entry, [...path, name]))
  }

  // "ready" now, "blocked" past the horizon, or "maybe".
  const accountState = async (conn, model) => {
    const locks = [conn[`modelLock_${model}`], conn.modelLock___all, conn.rateLimitedUntil].filter(Boolean).map(Date.parse)
    if (locks.some((until) => until > now + HORIZON)) return "blocked"
    const usage = await get(`/api/usage/${conn.id}`)
    const windows = Object.values(usage.quotas ?? {}).filter((q) => !q.unlimited)
    const left = (q) => q.remainingPercentage ?? q.remaining
    if (windows.some((q) => left(q) === 0 && Date.parse(q.resetAt) > now + HORIZON)) return "blocked"
    const ready = conn.testStatus === "active" && !locks.some((until) => until > now) && windows.every((q) => left(q) > 0)
    return ready ? "ready" : "maybe"
  }

  for (const entry of flatten(combo)) {
    const [alias, model] = entry.split("/")
    const provider = PROVIDERS.get(alias)
    if (!provider) throw new Error(`unknown provider in ${entry}`)
    if (d.disabled[alias]?.some((id) => id === model || id === baseModel(model))) continue
    const accounts = p.connections.filter((conn) => conn.provider === provider && conn.isActive)
    const states = await Promise.all(accounts.map((conn) => accountState(conn, model)))
    if (states.every((state) => state === "blocked")) continue
    if (provider === "claude" && baseModel(model) === observed && states.includes("ready")) return entry
    throw new Error(`${entry} may serve the next prompt`)
  }
  throw new Error(`${combo} has no available entry`)
}

export default {
  id: "9router-warm-claude",
  async setup(ctx) {
    const { enabled, apiKey, dashboardToken } = ctx.options ?? {}
    if (enabled !== true) return
    // Without the prompt, pings can't be recognized and would go through the combo.
    let prompt = await warmingPrompt()
    if (!prompt) throw new Error("set warming.prompt in the global opencode.json")
    const sessions = new Map() // sessionID -> latest normal request: { combo, settings, model }
    const requests = new WeakMap() // Request -> the same record, so a late reply can't update a newer one
    const isRouter = (event) => event.model.providerID === "9router" && event.request.url.endsWith(CHAT_PATH)

    await ctx.session.hook("http.response", (event) => {
      const record = requests.get(event.request)
      if (!record || !event.response.ok) return
      // Not awaited: the reply must not wait for this. A failed read leaves the session unwarmed.
      servedModel(event.response.clone()).then((model) => { record.model = model }, () => {})
    })

    await ctx.session.hook("http.request", async (event) => {
      if (event.kind === "primary") {
        sessions.delete(event.sessionID)
        if (!isRouter(event)) return
        // Everything but the messages. OpenCode's pings carry a different tool list, which would miss the cache.
        const settings = event.request.clone().json().then(({ messages, ...rest }) => rest, () => undefined)
        const record = { combo: event.model.id, settings }
        sessions.set(event.sessionID, record)
        requests.set(event.request, record)
        return
      }
      if (event.kind !== "generate" || !isRouter(event)) return
      const body = await event.request.clone().json().catch(() => undefined)
      const text = lastUserText(body)
      // A config broken after startup must not let pings through the combo: keep the last good prompt.
      prompt = await warmingPrompt().catch((error) => (console.warn(error.message), prompt))
      if (!text || text !== prompt) return

      try {
        const record = sessions.get(event.sessionID)
        if (!record?.model?.startsWith("claude-")) throw new Error("last reply was not from Claude")
        const signal = AbortSignal.any([event.request.signal, AbortSignal.timeout(10_000)])
        const base = event.request.url.slice(0, -CHAT_PATH.length) // the 9router provider's configured baseURL
        const model = await claudeTarget(record.combo, record.model, async (path) => {
          const res = await fetch(base + path, { headers: { "x-9r-cli-token": dashboardToken }, signal })
          if (!res.ok) throw new Error(`9Router ${path} returned ${res.status}`)
          return res.json()
        })
        const settings = await record.settings
        if (!settings) throw new Error("last prompt was unreadable")
        if (sessions.get(event.sessionID) !== record) throw new Error("a newer prompt was sent")
        const headers = new Headers(event.request.headers)
        headers.delete("content-length")
        headers.set("authorization", `Bearer ${apiKey}`)
        event.request = new Request(event.request.url, {
          method: "POST", headers, body: JSON.stringify({ ...settings, messages: body.messages, model }), signal: event.request.signal,
        })
      } catch (error) {
        // Answering locally stops the ping from being sent; OpenCode logs the reason.
        const message = `9router-warm-claude skipped: ${error.message}`
        event.response = Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 })
      }
    })
  },
}
