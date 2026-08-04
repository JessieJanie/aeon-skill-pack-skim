# Skim Clean Reads — Aeon skill pack

Give your Aeon agent clean web reading it pays for by itself.

[Skim](https://skim402.com) turns any URL into clean markdown — **~4x smaller
than the raw HTML**, so every downstream model step burns far fewer tokens.
Pay-per-call over [x402](https://x402.org): **$0.002 USDC on Base** per read
($0.005 with JavaScript rendering). No API key, no account, no subscription —
the wallet is the meter.

## Install

From your Aeon checkout:

```bash
bin/install-skill-pack JessieJanie/aeon-skill-pack-skim
```

Skills install disabled by default; enable `skim-read` in `aeon.yml` when ready.

## Skills

| Skill | What it does | Price |
|-------|--------------|-------|
| `skim-read` | Read any URL as clean markdown (`--js` for JS-heavy pages) | $0.002 / $0.005 |

## Requirements

- `AEON_X402_WALLET_PRIVATE_KEY` — a 0x-prefixed private key for a wallet
  holding a little USDC on Base mainnet. Use a **fresh, low-balance wallet**
  dedicated to agent spending — never your main wallet.
- Node 20+.

Optional env: `SKIM_API_BASE`, `SKIM_TIMEOUT_MS` (default 90s),
`SKIM_MAX_PRICE_USD` (client-side price ceiling, default $0.01),
`SKIM_OUTPUT_PATH`.

## Safety

- The runner does an **unpaid preflight** first and refuses to sign if the
  server quotes more than `SKIM_MAX_PRICE_USD`.
- Every call has a hard timeout plus a watchdog — a stalled payment client
  becomes a retryable error, never a frozen agent.
- Calls that never reach settlement are never charged, so retries after
  transient failures are generally safe. (Rare edge: a timeout can land
  after settlement — check recent wallet transfers if spend must be exact.)

## Scheduling

`skim-read` is invocation-style (takes a URL), not cron-style — call it from
your research/digest skills whenever they need page content. No default
schedule.

## Try before funding a wallet

Skim's MCP endpoint (`https://skim402.com/api/mcp`) has a small free tier —
useful for checking output quality before you fund an agent wallet.

## Links

- Site + docs: https://skim402.com
- Every other way to plug Skim in: https://github.com/JessieJanie/skim-tools

MIT licensed.
