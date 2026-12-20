import { rmSync } from "node:fs";

/** Removes the throwaway database directory playwright.config.ts made for this run. */
export default function globalTeardown() {
  const dir = process.env.E2E_PERSIST_DIR;
  if (dir && process.env.E2E_REMOVE_PERSIST_DIR === "1")
    rmSync(dir, { recursive: true, force: true });
}
