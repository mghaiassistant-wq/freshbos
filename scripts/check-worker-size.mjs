#!/usr/bin/env node
/**
 * Fails when the Worker upload is over budget, so the bundle can't quietly grow back (#335). Run
 * after `pnpm run build`:
 *
 *   pnpm run size
 *
 * It runs `cf deploy --dry-run --prebuilt` (no Cloudflare login needed), prints its output, and
 * reads the "Total Upload: … KiB / gzip: … KiB" line. Cloudflare's hard limit is 64 MiB uncompressed
 * on every plan (the old 3 MB compressed Free-plan limit was removed in September 2026), but a
 * bigger bundle still means slower Worker startup (1 s limit) and slower deploys. The budgets are documented in CONTRIBUTING.md
 * ("Worker size budget"). WORKER_GZIP_BUDGET_KIB and WORKER_RAW_BUDGET_KIB override them.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GZIP_BUDGET_KIB = Number(process.env.WORKER_GZIP_BUDGET_KIB) || 2.5 * 1024;
const RAW_BUDGET_KIB = Number(process.env.WORKER_RAW_BUDGET_KIB) || 10 * 1024;

// The project's own `cf` (node_modules/.bin), so this works under pnpm, vp or plain node.
const cf = fileURLToPath(
  new URL(`../node_modules/.bin/cf${process.platform === "win32" ? ".cmd" : ""}`, import.meta.url),
);
const run = spawnSync(cf, ["deploy", "--dry-run", "--prebuilt"], {
  encoding: "utf-8",
  env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
});
const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
process.stdout.write(output);
if (run.status !== 0) {
  console.error(`\n✗ cf deploy --dry-run failed (exit ${run.status ?? run.signal}).`);
  process.exit(1);
}

// Strip ANSI colour codes in case the CLI ignores NO_COLOR.
const match = /Total Upload:\s*([\d.,]+)\s*KiB\s*\/\s*gzip:\s*([\d.,]+)\s*KiB/.exec(
  output.replaceAll(/\u001b\[[0-9;]*m/g, ""),
);
if (!match) {
  console.error("\n✗ Couldn't find the 'Total Upload: … / gzip: …' line in the dry-run output.");
  process.exit(1);
}
const rawKib = Number(match[1].replaceAll(",", ""));
const gzipKib = Number(match[2].replaceAll(",", ""));
const summary =
  `Worker upload: ${gzipKib.toFixed(2)} KiB gzip (budget ${GZIP_BUDGET_KIB}), ` +
  `${rawKib.toFixed(2)} KiB uncompressed (budget ${RAW_BUDGET_KIB}).`;

if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

if (gzipKib > GZIP_BUDGET_KIB || rawKib > RAW_BUDGET_KIB) {
  console.error(`\n✗ ${summary}`);
  console.error(
    '  Over budget. Find what grew (CONTRIBUTING.md, "Worker size budget") and trim it before raising the budget.',
  );
  process.exit(1);
}
console.log(`\n✓ ${summary}`);
