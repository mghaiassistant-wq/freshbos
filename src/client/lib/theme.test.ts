import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  THEME_INIT_SCRIPT,
  THEME_STORAGE_KEY,
  getThemePreference,
  metaContentForPreference,
  resetThemeStateForTests,
  resolveTheme,
  setThemePreference,
} from "./theme";

describe("theme", () => {
  beforeEach(() => {
    resetThemeStateForTests();
  });

  it("maps preferences to color-scheme meta values", () => {
    expect(metaContentForPreference("system")).toBe("light dark");
    expect(metaContentForPreference("light")).toBe("light");
    expect(metaContentForPreference("dark")).toBe("dark");
  });

  it("resolves system preference from the active OS scheme", () => {
    expect(resolveTheme("system", "light")).toBe("light");
    expect(resolveTheme("system", "dark")).toBe("dark");
    expect(resolveTheme("light", "dark")).toBe("light");
    expect(resolveTheme("dark", "light")).toBe("dark");
  });

  it("defaults to system and updates in-memory preference without DOM", () => {
    expect(getThemePreference()).toBe("system");
    setThemePreference("dark");
    expect(getThemePreference()).toBe("dark");
    setThemePreference("system");
    expect(getThemePreference()).toBe("system");
  });

  it("keeps the inline init script scoped to the stored key", () => {
    expect(THEME_INIT_SCRIPT).toContain(THEME_STORAGE_KEY);
    expect(THEME_INIT_SCRIPT).toContain('meta[name="color-scheme"]');
  });
});
