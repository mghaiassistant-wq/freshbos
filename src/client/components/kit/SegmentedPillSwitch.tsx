import { Fragment } from "react";
import type { ReactNode } from "react";
import { onTabListKeyDown } from "../ui";

export type SegmentedOption<T extends string = string> = {
  value: T;
  label: ReactNode;
  count?: number;
};

export interface SegmentedPillSwitchProps<T extends string = string> {
  options: Array<SegmentedOption<T> | T>;
  value: T;
  onChange: (value: T) => void;
  /** Render the full-width horizontal rule behind the centered pill (default: true). */
  withLine?: boolean;
  className?: string;
}

/**
 * Segmented pill switch sitting centered on a horizontal rule:
 * e.g. `From Me | To Me`, `Overview | Relationship`, `Day | Week | Month | All`, `Items | Services`.
 */
export function SegmentedPillSwitch<T extends string = string>({
  options,
  value,
  onChange,
  withLine = true,
  className = "",
}: SegmentedPillSwitchProps<T>) {
  const normalized: SegmentedOption<T>[] = options.map((opt) =>
    typeof opt === "string" ? { value: opt, label: opt } : opt,
  );

  const activeMissing = !normalized.some((opt) => opt.value === value);

  return (
    <div
      className={`ui-seg-wrap ${withLine ? "with-line" : ""} ${className}`.trim()}
      role="tablist"
      onKeyDown={onTabListKeyDown}
    >
      <div className="ui-seg-pill">
        {normalized.map((opt, idx) => {
          const isActive = opt.value === value;
          const prevActive = idx > 0 && normalized[idx - 1].value === value;
          const showSep = idx > 0 && !isActive && !prevActive;
          return (
            <Fragment key={opt.value}>
              {showSep && <span className="ui-seg-sep" aria-hidden="true" />}
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive || (activeMissing && idx === 0) ? 0 : -1}
                className={`ui-seg-btn ${isActive ? "active" : ""}`}
                onClick={() => onChange(opt.value)}
              >
                {opt.label}
                {typeof opt.count === "number" && (
                  <span style={{ marginLeft: 5, opacity: 0.85, fontSize: 12 }}>({opt.count})</span>
                )}
              </button>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
