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
const OUTPUT_PATH = process.env.SKIM_OUTPUT_PATH ?? ".outputs/skim-read.md";
const USDC_DECIMALS = 6;
const BASE_CAIP = "eip155:8453";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"; // USDC on Base mainnet

function die(message, code) {
  console.error(`[skim-read] ${message}`);
  process.exit(code);
}

function envNumber(name, fallback, { min, max }) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    die(`${name}=${raw} is invalid (must be a number between ${min} and ${max})`, 2);
  }
  return value;
}

const TIMEOUT_MS = envNumber("SKIM_TIMEOUT_MS", 90_000, { min: 1_000, max: 600_000 });
const WATCHDOG_MS = TIMEOUT_MS + 15_000;
const MAX_PRICE_USD = envNumber("SKIM_MAX_PRICE_USD", 0.01, { min: 0.000001, max: 1 });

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

/**
 * Bind the ceiling check to the ONE requirement we are willing to pay:
 * scheme "exact", network Base mainnet, asset USDC. Anything else — absent,
 * ambiguous, unknown asset, unreadable amount — is rejected before signing.
 */
function acceptableQuote(accepts) {
  if (!Array.isArray(accepts)) return { error: "402 quote has no accepts[] array" };
  const matches = accepts.filter(
    (r) =>
      r?.scheme === "exact" &&
      r?.network === BASE_CAIP &&
      String(r?.asset ?? "").toLowerCase() === BASE_USDC,
  );
  if (matches.length === 0) return { error: "no exact/Base-mainnet/USDC payment option in quote" };
  if (matches.length > 1) return { error: "ambiguous quote: multiple exact/Base/USDC options" };
  const atomic = matches[0].maxAmountRequired ?? matches[0].amount ?? matches[0].maxAmount;
  const price = Number(atomic) / 10 ** USDC_DECIMALS;
  if (atomic == null || !Number.isFinite(price) || price < 0) {
    return { error: `unreadable quote amount: ${atomic}` };
  }
  return { price };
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
  const { price, error } = acceptableQuote(quote?.accepts);
  if (error) die(`refusing to pay: ${error}`, 2);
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
  // Enforce the ceiling AT THE SIGNING BOUNDARY, not just on the preflight
  // quote: the payment client re-fetches its own 402 and pays whatever THAT
  // response demands, so a substituted second quote must be caught here —
  // the last point before an authorization exists.
  const maxAtomic = BigInt(Math.round(MAX_PRICE_USD * 10 ** USDC_DECIMALS));
  const guardedSignTypedData = (msg) => {
    const chainId = Number(msg?.domain?.chainId);
    const contract = String(msg?.domain?.verifyingContract ?? "").toLowerCase();
    const value = msg?.message?.value;
    if (chainId !== base.id || contract !== BASE_USDC) {
      throw new Error(
        `refusing to sign: authorization is not for USDC on Base mainnet (chainId=${chainId}, contract=${contract})`,
      );
    }
    let atomic;
    try {
      atomic = BigInt(value);
    } catch {
      throw new Error(`refusing to sign: unreadable authorization value: ${value}`);
    }
    if (atomic < 0n || atomic > maxAtomic) {
      throw new Error(
        `refusing to sign: authorization for ${atomic} atomic USDC exceeds SKIM_MAX_PRICE_USD ceiling (${maxAtomic})`,
      );
    }
    return account.signTypedData(msg);
  };
  const signer = toClientEvmSigner(
    { address: account.address, signTypedData: guardedSignTypedData },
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
    const message = String(err?.message ?? err);
    // Signing-guard rejections are permanent (spend-safety), not transient.
    die(`paid read failed: ${message}`, message.includes("refusing to sign") ? 2 : 3);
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
