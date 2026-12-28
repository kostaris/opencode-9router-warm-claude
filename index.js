import { execFile } from "node:child_process"

const CHAT_PATH = "/v1/chat/completions"
const HORIZON = 15 * 60_000 // earlier combo entries must stay unavailable this long
const RESTART = "[warm-restart] Reply with exactly: OK" // must differ from warming.prompt, or OpenCode won't restart
const MAX_WARM = 60 * 60_000
const PROVIDERS = new Map([["cc", "claude"], ["cx", "codex"], ["ag", "antigravity"]])
const baseModel = (model) => model.replace(/\([^()]+\)$/, "")

// OpenCode gives plugins no config access, so ask its CLI, which applies every config layer and override.
// ponytail: one process per background request; use a plugin config API or a warming flag once either exists.
// The output holds secrets: never log it or parser errors that may quote it.
function warmingConfig(directory) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("9router-warm-claude cannot read the config with `opencode debug config`"))
    execFile(process.execPath, ["debug", "config"], { cwd: directory, timeout: 10_000, maxBuffer: 16 << 20 }, (error, stdout) => {
      if (error) return fail()
      try {
        // Like OpenCode: the last document that sets `warming` wins as a whole.
        const warming = JSON.parse(stdout).findLast((entry) => entry.info?.warming !== undefined)?.info.warming
        if (warming && !warming.prompt) console.warn("9router-warm-claude: set warming.prompt, or pings go through the combo")
        resolve(warming)
      } catch {
        fail()
      }
    })
  })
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
    // Read on demand, not here: setup can run while the server is still starting.
    let warming
    const readWarming = async () =>
      (warming = await warmingConfig(ctx.location.directory).catch((error) => (console.warn(error.message), warming)))
    const timers = new Map() // sessionID -> next /warm restart
    const stop = (sessionID) => {
      clearTimeout(timers.get(sessionID))
      timers.delete(sessionID)
    }
    const sessions = new Map() // sessionID -> latest normal request: { combo, settings, model }
    const requests = new WeakMap() // Request -> the same record, so a late reply can't update a newer one
    const isRouter = (event) => event.model.providerID === "9router" && event.request.url.endsWith(CHAT_PATH)

    // OpenCode restarts a session's warming window on every generate request, so /warm only has to send one per window.
    // ponytail: uses the top-level duration and interval, not a model's cache.warming; timers are lost on reload.
    const restart = (sessionID, end, duration, step) => {
      stop(sessionID)
      const now = Date.now()
      // The last restart is one window before the end.
      const next = Math.min(now + step, end - duration)
      if (next > now) timers.set(sessionID, setTimeout(() => restart(sessionID, end, duration, step), next - now))
      ctx.session.generate({ sessionID, prompt: RESTART })
        .catch((error) => console.warn(`9router-warm-claude /warm: ${error.message}`))
    }

    await ctx.command.transform((editor) => editor.add({
      name: "warm",
      description: "Keep this session's Claude cache warm: /warm 45m (max 1h) or /warm off",
      async execute({ sessionID, prompt }) {
        const arg = prompt?.text?.trim()
        if (arg === "off") return stop(sessionID)
        const [, amount, unit] = arg?.match(/^(\d+)(m|h)$/) ?? []
        const time = Math.min(Number(amount) * (unit === "h" ? 3_600_000 : 60_000), MAX_WARM)
        if (!(time > 0)) throw new Error("usage: /warm <minutes>m, /warm 1h or /warm off")
        if (!sessions.get(sessionID)?.model?.startsWith("claude-")) throw new Error("send a prompt answered by Claude first")
        const config = await readWarming()
        if (!config?.prompt) throw new Error("set warming.prompt to use /warm")
        // The resolved config reports durations as "<number> millis".
        const duration = parseFloat(config.duration) || 30 * 60_000
        const interval = parseFloat(config.interval) // NaN for "auto"
        // Restart where OpenCode's next ping would have been.
        restart(sessionID, Date.now() + time, duration, interval ? Math.ceil(duration / interval) * interval : duration)
      },
    }))

    await ctx.session.hook("http.response", (event) => {
      const record = requests.get(event.request)
      if (!record || !event.response.ok) return
      // Not awaited: the reply must not wait for this. A failed read leaves the session unwarmed.
      servedModel(event.response.clone()).then((model) => { record.model = model }, () => {})
    })

    await ctx.session.hook("http.request", async (event) => {
      if (event.kind === "primary") {
        stop(event.sessionID)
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
      // A failed read must not let pings through the combo: the last good prompt is kept.
      if (!text || (text !== RESTART && text !== (await readWarming())?.prompt)) return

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

    return () => [...timers.keys()].forEach(stop)
  },
}
