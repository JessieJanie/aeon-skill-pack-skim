#!/usr/bin/env node
/**
 * Regression test: quote substitution must NOT bypass the price ceiling.
 *
 * A mock x402 v2 server returns a LOW quote ($0.002) on the first 402
 * (the preflight) and a HIGH quote ($0.05) on every subsequent 402 (the
 * one the payment client actually pays). The runner's preflight passes,
 * but the signing-boundary guard must refuse the high authorization and
 * exit 2 — no signature, no payment.
 *
 * Runs fully offline with a throwaway key. Usage: node test-quote-substitution.mjs
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { generatePrivateKey } from "viem/accounts";

const LOW_ATOMIC = "2000"; // $0.002 — under the default $0.01 ceiling
const HIGH_ATOMIC = "50000"; // $0.05 — over the ceiling

function quoteHeader(amount) {
  const quote = {
    x402Version: 2,
    error: "Payment required",
    resource: { url: "http://mock/api/v2/read", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount,
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0x0000000000000000000000000000000000000001",
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  return Buffer.from(JSON.stringify(quote)).toString("base64");
}

let requestCount = 0;
const server = createServer((req, res) => {
  requestCount += 1;
  const amount = requestCount === 1 ? LOW_ATOMIC : HIGH_ATOMIC;
  res.writeHead(402, {
    "content-type": "application/json",
    "payment-required": quoteHeader(amount),
  });
  res.end("{}");
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  const child = spawn(
    process.execPath,
    ["run.mjs", "--url", "https://example.com"],
    {
      env: {
        ...process.env,
        SKIM_API_BASE: `http://127.0.0.1:${port}`,
        AEON_X402_WALLET_PRIVATE_KEY: generatePrivateKey(),
        SKIM_TIMEOUT_MS: "15000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  child.on("exit", (code) => {
    server.close();
    const refused = /refusing to sign/.test(output);
    if (code === 2 && refused && requestCount >= 2) {
      console.log("PASS: substituted high quote was refused at the signing boundary (exit 2)");
      process.exit(0);
    }
    console.error(`FAIL: exit=${code}, requests=${requestCount}, refused=${refused}`);
    console.error(output);
    process.exit(1);
  });
});
