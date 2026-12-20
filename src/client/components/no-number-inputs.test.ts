/**
 * Numbers in the app are typed into the shared DecimalInput (src/client/components/decimal-input.tsx),
 * or MoneyInput / DecimalField built on it (#299). `<input type="number">` accepts "2e10", changes
 * value on the scroll wheel and arrow keys, has no digit cap and reports "" for a partial "-" or "1.",
 * so this fails when one comes back, and when a bare `inputMode="decimal"` text field skips the filter.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const CLIENT = path.resolve(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Lines matching `re`, outside comments, as "file:line". */
function offenders(re: RegExp, skip: string[] = []): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(CLIENT)) {
    const rel = path.relative(CLIENT, file);
    if (skip.includes(rel)) continue;
    readFileSync(file, "utf-8")
      .split("\n")
      .forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
        if (re.test(line)) found.push(`${rel}:${i + 1}`);
      });
  }
  return found;
}

describe("number fields", () => {
  it('use DecimalInput, not <input type="number">', () => {
    expect(offenders(/type\s*[=:]\s*\{?\s*["'`]number["'`]/)).toEqual([]);
  });

  it("don't hand-roll an unfiltered decimal text field", () => {
    expect(
      offenders(/inputMode\s*=\s*\{?\s*["'`]decimal["'`]/, ["components/decimal-input.tsx"]),
    ).toEqual([]);
  });
});
