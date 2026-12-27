# Claude-only warming

The existing 9Router provider plugin handles normal prompts. OpenCode schedules top-level warming at 4:45 intervals for up to 15 minutes. This plugin matches the last primary response to its exact HTTP request and checks the current combo and account quota. Unknown routing, an earlier entry that might become eligible within 15 minutes, or a different predicted model blocks the ping.

In the OpenCode config for the projects you want to warm, keep the existing 9Router provider plugin and add this entry to `plugins`. Use the absolute path to this checkout as `package`:

```jsonc
{
  "package": "9router-warm-claude",
  "options": {
    "enabled": true,
    "apiKey": "{env:NINEROUTER_WARM_API_KEY}",
    "dashboardToken": "{env:NINEROUTER_DASHBOARD_TOKEN}"
  }
}
```

Configure the matching top-level `warming` block in the same config:

```jsonc
"warming": {
  "prompt": "[9r-warm] Do not perform any work or use tools. Reply with exactly: OK",
  "interval": "285 seconds",
  "duration": "15 minutes"
}
```

Set `NINEROUTER_WARM_API_KEY` to a 9Router inference key allowed to call the direct Claude targets. Set `NINEROUTER_DASHBOARD_TOKEN` to a 9Router CLI token accepted as `x-9r-cli-token` on protected routing and quota endpoints. Both variables must be available to the OpenCode service. Neither the dashboard password nor `/api/keys` is used. Missing credentials or rejected metadata calls block warming, not normal prompts. The gateway uses HTTP; use it only over a trusted network.

An eligible ping targets the direct Claude entry with no GPT fallback. 9Router chooses the account. This is a forecast, not a guarantee of how the next real prompt will route or whether the ping will hit the cache. Media requests are skipped. The ping uses normal Chat Completions, not zero-output prewarming.

Rollback: set `warming` to `false` and remove the explicit `9router-claude-warm` plugin entry from `opencode.json`. From this checkout, run `node check.mjs` for offline checks.
