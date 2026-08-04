---
name: skim-read
category: research
description: Read any web page as clean markdown via Skim (skim402.com) — pay-per-call x402, $0.002 USDC on Base, no API key, no signup. Output is ~4x smaller than raw HTML, so downstream model steps burn far fewer tokens. Use for research, digests, article ingestion, competitive monitoring, or any skill that needs web page content without the boilerplate.
var: "URL"
tags: [research, web, reader, markdown, x402, base, skim]
---

> **${var}** — the page to read, e.g. `https://example.com/article`. Required.
> Append `;JS=1` to render JavaScript-heavy pages (costs $0.005 instead of $0.002).

## What this skill does

Calls Skim's clean-reader x402 endpoint:

- `GET https://skim402.com/api/v2/read?url=<URL>` — $0.002 USDC
- `GET https://skim402.com/api/v2/read/js?url=<URL>` — $0.005 USDC (headless render)

The runner performs the x402 402 → sign → retry flow (EIP-3009 USDC
authorization on Base, settled by the CDP facilitator), enforces a
client-side price ceiling before signing, and writes clean markdown to
`.outputs/skim-read.md`. The markdown is typically ~4x smaller than the
raw HTML of the same page — that reduction is the point: fewer tokens
for every model step that reads it.

No API key, no account. The wallet is the identity and the meter.

## Required env vars

- `AEON_X402_WALLET_PRIVATE_KEY` — paying wallet private key, 0x-prefixed,
  holding a little USDC on Base mainnet.

## Optional env vars

- `SKIM_API_BASE` — default `https://skim402.com`.
- `SKIM_TIMEOUT_MS` — per-call deadline, default `90000`.
- `SKIM_MAX_PRICE_USD` — refuse to sign if the server quotes more than
  this, default `0.01`.
- `SKIM_OUTPUT_PATH` — default `.outputs/skim-read.md`.

## What to do

Read `${var}`. If empty, log `SKIM_NO_URL` and exit.

Parse the target: the URL, optionally followed by `;JS=1`.

Then invoke:

```bash
cd skills/skim-read
npm install --omit=dev
node run.mjs --url "$URL"          # basic read, $0.002
node run.mjs --url "$URL" --js     # JS-rendered read, $0.005
```

Exit codes:

- `0` — read completed, markdown written to the output path.
- `2` — permanent failure (bad URL, price over ceiling, missing env).
- `3` — transient failure (network, timeout, 5xx). Usually safe to retry:
  a call that never reached settlement is never charged. Rare edge: a
  timeout can fire after payment settled but before the response arrived —
  if spend must be exact, check the wallet's recent Base USDC transfers
  before retrying.

The runner prints the page title, word count, output size, and the
settlement transaction (basescan link) when payment occurred.

## Aeon conventions

- Log a one-line result (URL, word count, price) to `memory/logs/${today}.md`.
- If the read fails permanently, note the URL and error code in the log —
  do not retry `2` exits.
- Free preview without a wallet: Skim's MCP endpoint
  (`https://skim402.com/api/mcp`) has a small free tier if you want to
  evaluate output quality before funding a wallet.
