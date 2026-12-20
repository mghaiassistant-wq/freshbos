import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "color-scheme";
export const LIGHT_THEME_COLOR = "#0067c0";
export const DARK_THEME_COLOR = "#094785";

const listeners = new Set<() => void>();
let inMemoryPreference: ThemePreference | null = null;
let initialized = false;

function isStoredTheme(value: unknown): value is ResolvedTheme {
  return value === "light" || value === "dark";
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isStoredTheme(raw)) return raw;
    return "system";
  } catch {
    return inMemoryPreference ?? "system";
  }
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveTheme(
  preference: ThemePreference,
  system: ResolvedTheme = getSystemTheme(),
): ResolvedTheme {
  return preference === "system" ? system : preference;
}

export function metaContentForPreference(preference: ThemePreference): string {
  return preference === "system" ? "light dark" : preference;
}

export function applyThemePreference(preference: ThemePreference): void {
  if (typeof document === "undefined") return;
  const content = metaContentForPreference(preference);
  const existing = document.querySelectorAll<HTMLMetaElement>('meta[name="color-scheme"]');
  let meta = existing[0] ?? null;
  for (let i = 1; i < existing.length; i++) existing[i]?.remove();
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "color-scheme";
    document.head.appendChild(meta);
  }
  if (meta.content !== content) meta.content = content;

  if (preference === "system") {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = preference;
  }

  const themeMetas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMetas.length > 0) {
    const resolved = resolveTheme(preference);
    const activeColor = resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
    themeMetas.forEach((tag) => {
      if (!tag.media) {
        tag.content = activeColor;
      } else if (preference === "system") {
        tag.content = tag.media.includes("dark") ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
      } else {
        tag.content = activeColor;
      }
    });
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function ensureGlobalListeners(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    const next = readStoredPreference();
    inMemoryPreference = next;
    applyThemePreference(next);
    notify();
  });

  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      applyThemePreference(getThemePreference());
      notify();
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
    }
  }
}

export function getThemePreference(): ThemePreference {
  if (inMemoryPreference !== null) return inMemoryPreference;
  return readStoredPreference();
}

export function setThemePreference(preference: ThemePreference): void {
  inMemoryPreference = preference;
  if (typeof window !== "undefined") {
    try {
      if (preference === "system") {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, preference);
      }
    } catch {
      inMemoryPreference = preference;
    }
  }
  applyThemePreference(preference);
  notify();
}

function subscribe(listener: () => void): () => void {
  ensureGlobalListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme(): {
  preference: ThemePreference;
  system: ResolvedTheme;
  resolved: ResolvedTheme;
  setPreference: (preference: ThemePreference) => void;
} {
  const preference = useSyncExternalStore<ThemePreference>(
    subscribe,
    getThemePreference,
    () => "system",
  );
  const system = useSyncExternalStore<ResolvedTheme>(subscribe, getSystemTheme, () => "light");
  return {
    preference,
    system,
    resolved: resolveTheme(preference, system),
    setPreference: setThemePreference,
  };
}

export function resetThemeStateForTests(): void {
  inMemoryPreference = null;
}

export const THEME_INIT_SCRIPT = `(function(){try{var c=localStorage.getItem("${THEME_STORAGE_KEY}");if(c==="light"||c==="dark"){var m=document.querySelector('meta[name="color-scheme"]');if(m)m.content=c;document.documentElement.dataset.theme=c;}}catch(e){}})();`;
