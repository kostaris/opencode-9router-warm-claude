# 9router-warm-claude

Sends OpenCode's warming pings straight to the Claude model that 9Router last used for the session, and skips them when warming Claude would be pointless. Normal prompts are never changed.

## How it works

1. For each normal prompt, it reads the `model` field in 9Router's reply.
2. When OpenCode sends a warming ping, it checks 9Router's combos, accounts and quotas.
3. If the same Claude model would serve the next prompt, the ping goes to that `cc/...` entry, so it can't fall back to another provider. It reuses the last prompt's tools and settings, because OpenCode's pings carry a different tool list and would miss the cache. Otherwise the ping is stopped before it leaves.

OpenCode owns the timer and the prompt, and only warms top-level sessions.

## Setup

In the global `opencode.json`, next to the normal 9Router plugin:

```jsonc
"plugins": [
  {
    "package": "./plugins/9router-warm-claude",
    "options": {
      "enabled": true,
      "apiKey": "...",         // 9Router key allowed to call the cc/ models directly
      "dashboardToken": "..."  // 9Router CLI token (x-9r-cli-token); grants admin access
    }
  }
],
"warming": {
  "prompt": "[keep-alive] Reply with exactly: OK",
  "interval": "285 seconds",
  "duration": "15 minutes"
}
```

Both options also accept `{file:/path/to/secret}`. Keep the plugin in one place only; a second copy fails with a duplicate ID.

## Limits

- OpenCode doesn't label pings, so they are recognized by an exact match with `warming.prompt` in the global `opencode.json`. Overriding the prompt in a project's config isn't supported.
- The route check is a forecast from 9Router's current state. It treats an earlier entry as unavailable only if it stays so for 15 minutes.
- The 9Router address comes from the normal 9Router plugin's `baseURL`; there is nothing to set here. Both credentials are sent there, so over plain HTTP use it only on a trusted network.
- Avoid prompts like "Say nothing". 9Router treats an empty reply as a failure and tries the next model in the combo.

## Development

Run `node check.mjs`, then copy `index.js` to the live plugin folder. Don't edit the live copy.
