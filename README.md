# Skim Clean Reads — Aeon skill pack

This Aeon-specific skill pack gives an agent clean reads and optional
JavaScript/browser rendering through Skim's x402 pay-per-call path.
Skim Markdown is typically **~4x smaller than raw HTML in measured comparisons**.

This adapter intentionally focuses on URL reads. Skim's broader API and MCP
toolkit also supports batch reads, structured extraction, linked-page crawling,
PDFs, page-change watches, and curated Signals. Card-plan API keys are the
recommended setup outside this wallet-native Aeon adapter.

Evaluate the full platform in the [Playground](https://skim402.com/playground)
or [Workbench](https://skim402.com/workbench) before funding an agent wallet.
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

Use Skim's [Playground](https://skim402.com/playground) for a quick clean read,
or the [Workbench](https://skim402.com/workbench) to test batches, extraction,
crawl, PDFs, watches, and Signals. The broader platform's recommended setup is
a card-plan API key; this Aeon adapter remains x402-specific.

## Links

- Site + docs: https://skim402.com
- Every other way to plug Skim in: https://github.com/JessieJanie/skim-tools

MIT licensed.
