// Two-key shortcuts don't fire while focus is on a field or a control (#523).
import { describe, expect, it } from "vite-plus/test";
import { shortcutIgnoredFor } from "./shortcut-target";

const el = (tagName: string, attrs: Record<string, string> = {}, isContentEditable = false) => ({
  tagName: tagName.toUpperCase(),
  isContentEditable,
  getAttribute: (name: string) => attrs[name] ?? null,
});

describe("shortcutIgnoredFor", () => {
  it("ignores fields, buttons and links", () => {
    for (const tag of ["input", "textarea", "select", "button", "a"]) {
      expect(shortcutIgnoredFor(el(tag) as unknown as EventTarget)).toBe(true);
    }
  });

  it("ignores contenteditable and control roles", () => {
    expect(shortcutIgnoredFor(el("div", {}, true) as unknown as EventTarget)).toBe(true);
    expect(shortcutIgnoredFor(el("div", { role: "menuitem" }) as unknown as EventTarget)).toBe(
      true,
    );
    expect(shortcutIgnoredFor(el("span", { role: "button" }) as unknown as EventTarget)).toBe(true);
  });

  it("runs from the page body and plain elements", () => {
    expect(shortcutIgnoredFor(el("body") as unknown as EventTarget)).toBe(false);
    expect(shortcutIgnoredFor(el("main") as unknown as EventTarget)).toBe(false);
    expect(shortcutIgnoredFor(null)).toBe(false);
  });
});
