#!/usr/bin/env node
/**
 * skim-read — pay-per-call clean web reads via Skim (skim402.com) over x402.
 *
 * Flow: unpaid preflight (inspect the 402 quote, enforce a price ceiling)
 * → paid retry via @x402/fetch (EIP-3009 USDC authorization on Base)
 * → write clean markdown to the output path.
 *
 * Every network call carries an AbortSignal deadline AND a watchdog race —
 * payment clients can stall in signing/RPC without honoring the abort.
 * Unsettled x402 calls are never charged, so transient failures (exit 3)
 * are always safe to retry.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createWalletClient, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme, toClientEvmSigner } from "@x402/evm";

const API_BASE = (process.env.SKIM_API_BASE ?? "https://skim402.com").replace(/\/+$/, "");
const TIMEOUT_MS = Number(process.env.SKIM_TIMEOUT_MS ?? 90_000);
const WATCHDOG_MS = TIMEOUT_MS + 15_000;
const MAX_PRICE_USD = Number(process.env.SKIM_MAX_PRICE_USD ?? 0.01);
const OUTPUT_PATH = process.env.SKIM_OUTPUT_PATH ?? ".outputs/skim-read.md";
const USDC_DECIMALS = 6;

function die(message, code) {
  console.error(`[skim-read] ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = { url: null, js: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url") out.url = argv[++i];
    else if (arg === "--js") out.js = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node run.mjs --url <https://...> [--js]");
      process.exit(0);
    } else die(`unknown arg: ${arg}`, 2);
  }
  if (!out.url) die("--url is required", 2);
  let parsed;
  try {
    parsed = new URL(out.url);
  } catch {
    die(`not a valid URL: ${out.url}`, 2);
  }
  if (!/^https?:$/.test(parsed.protocol)) die("only http(s) URLs are supported", 2);
  return out;
}

/**
 * Race a promise against a watchdog deadline. The AbortSignal on the fetch
 * covers both HTTP legs, but signing/RPC inside the payment client can hang
 * without honoring it — the watchdog turns that into a retryable failure.
 */
function withWatchdog(promise, ms, label) {
  let timer;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded watchdog deadline (${ms}ms)`)), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    watchdog,
  ]).catch((err) => {
    clearTimeout(timer);
    // Swallow the losing promise's late rejection.
    promise.catch(() => {});
    throw err;
  });
}

function quotedPriceUsd(accepts) {
  const req = accepts.find(
    (r) => r?.scheme === "exact" && String(r?.network).includes("8453"),
  ) ?? accepts[0];
  if (!req) return null;
  const atomic = req.maxAmountRequired ?? req.amount ?? req.maxAmount;
  if (atomic == null) return null;
  return Number(atomic) / 10 ** USDC_DECIMALS;
}

async function main() {
  const { url, js } = parseArgs(process.argv);
  const privateKey = process.env.AEON_X402_WALLET_PRIVATE_KEY;
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    die("AEON_X402_WALLET_PRIVATE_KEY env var is required (0x-prefixed, 64 hex chars)", 2);
  }

  const path = js ? "/api/v2/read/js" : "/api/v2/read";
  const target = `${API_BASE}${path}?url=${encodeURIComponent(url)}`;

  // 1. Unpaid preflight: fetch the 402 quote, refuse anything over the ceiling.
  let preflight;
  try {
    preflight = await withWatchdog(
      fetch(target, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) }),
      WATCHDOG_MS,
      "preflight",
    );
  } catch (err) {
    die(`preflight failed: ${err.message}`, 3);
  }
  if (preflight.status !== 402) {
    // Server should always quote first; anything else is unexpected.
    const body = await preflight.text().catch(() => "");
    die(`expected 402 quote, got ${preflight.status}: ${body.slice(0, 200)}`, preflight.status >= 500 ? 3 : 2);
  }
  // x402 v2 carries the quote base64-encoded in the PAYMENT-REQUIRED header
  // (the body is `{}`); fall back to a JSON body for v1-style servers.
  let quote = null;
  const quoteHeader = preflight.headers.get("payment-required");
  if (quoteHeader) {
    try {
      quote = JSON.parse(Buffer.from(quoteHeader, "base64").toString("utf8"));
    } catch {
      /* fall through to body */
    }
  }
  if (!quote) quote = await preflight.json().catch(() => null);
  const price = quotedPriceUsd(quote?.accepts ?? []);
  if (price == null) die("402 response carried no readable price quote", 2);
  if (price > MAX_PRICE_USD) {
    die(`server quoted $${price} — over SKIM_MAX_PRICE_USD ceiling ($${MAX_PRICE_USD}); refusing to sign`, 2);
  }
  console.log(`[skim-read] quote: $${price} USDC on Base for ${js ? "JS-rendered" : "basic"} read`);

  // 2. Paid call.
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({
    account,
    transport: http(process.env.BASE_RPC_URL ?? "https://mainnet.base.org"),
    chain: base,
  }).extend(publicActions);
  const signer = toClientEvmSigner(
    { address: account.address, signTypedData: (msg) => account.signTypedData(msg) },
    wallet,
  );
  const client = new x402Client().register("eip155:8453", new ExactEvmScheme(signer));
  const fetchWithPay = wrapFetchWithPayment(fetch, client);

  let res;
  try {
    res = await withWatchdog(
      fetchWithPay(target, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) }),
      WATCHDOG_MS,
      "paid read",
    );
  } catch (err) {
    die(`paid read failed: ${err.message}`, 3);
  }

  const settleHeader = res.headers.get("x-payment-response");
  if (settleHeader) {
    try {
      const decoded = decodePaymentResponseHeader(settleHeader);
      const tx = decoded?.transaction;
      if (tx) console.log(`[skim-read] settled: https://basescan.org/tx/${tx}`);
    } catch {
      /* settlement header is informational only */
    }
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    die(`read failed: ${res.status} ${body.slice(0, 300)}`, res.status >= 500 ? 3 : 2);
  }

  const data = await res.json();
  const markdown = data?.markdown ?? "";
  if (!markdown.trim()) die("server returned an empty read", 3);

  const outPath = resolve(OUTPUT_PATH);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, markdown, "utf8");

  const title = data?.metadata?.title ?? "<untitled>";
  const words = data?.wordCount ?? markdown.split(/\s+/).filter(Boolean).length;
  console.log(`[skim-read] title: ${title}`);
  console.log(`[skim-read] words: ${words}, bytes: ${Buffer.byteLength(markdown)}`);
  console.log(`[skim-read] wrote ${outPath}`);
}

main().catch((err) => {
  console.error(`[skim-read] unexpected failure: ${err?.stack ?? err}`);
  process.exit(3);
});
