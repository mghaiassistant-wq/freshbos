import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "../lib/theme";
import type { ThemePreference } from "../lib/theme";

const OPTIONS: Array<{ value: ThemePreference; label: string; icon: typeof Sun }> = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

export function ThemeMenuControl() {
  const { preference, system, setPreference } = useTheme();
  return (
    <div className="account-menu-theme">
      <div className="account-menu-theme-head">
        <span>Appearance</span>
        <span className="muted">
          {preference === "system"
            ? `System (${system})`
            : preference === "dark"
              ? "Dark"
              : "Light"}
        </span>
      </div>
      <div className="theme-segmented" role="radiogroup" aria-label="Color theme">
        {OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = preference === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`theme-segmented-btn${active ? " active" : ""}`}
              onClick={() => setPreference(value)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AppearanceSettings() {
  const { preference, system, setPreference } = useTheme();
  return (
    <div className="modal-body" style={{ borderTop: "1px solid var(--border)" }}>
      <h4 className="modal-section-title">Appearance</h4>
      <p className="muted" style={{ fontSize: 13, margin: "0 0 12px" }}>
        Choose how Freshbos looks on this browser. System follows your device setting (currently{" "}
        {system}).
      </p>
      <div
        className="theme-segmented theme-segmented-lg"
        role="radiogroup"
        aria-label="Color theme"
      >
        {OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = preference === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`theme-segmented-btn${active ? " active" : ""}`}
              onClick={() => setPreference(value)}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{value === "system" ? `System (${system})` : label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
