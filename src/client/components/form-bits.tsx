import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { UnsavedChangesGuard, useUnsavedChanges } from "./unsaved-changes";
import type { HTMLAttributes, KeyboardEvent, ReactNode } from "react";
import { X } from "lucide-react";
import { DecimalInput } from "./decimal-input";
import type { DecimalRules } from "./decimal-input";
import { PageHeader } from "./ui";

// useLayoutEffect warns during SSR; the label wiring only matters in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const CONTROL_SELECTOR = "input:not([type=hidden]), select, textarea, button";

type DescribableControl = {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): unknown;
  removeAttribute(name: string): unknown;
  dataset: DOMStringMap;
};

/**
 * Ties a field's hint and error to its control: `aria-describedby` lists them (after any
 * description the control set itself), and an error sets `aria-invalid="true"` (WCAG 3.3.1,
 * 1.3.1). `ownedIds` are the ids this field may have added before, so a cleared one is removed.
 */
export function describeControl(
  control: DescribableControl,
  {
    hintId,
    errorId,
    ownedIds,
  }: { hintId: string | null; errorId: string | null; ownedIds: string[] },
) {
  const own = (control.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter((t) => t && !ownedIds.includes(t));
  const describedBy = [...own, hintId ?? "", errorId ?? ""].filter(Boolean);
  if (describedBy.length) control.setAttribute("aria-describedby", describedBy.join(" "));
  else control.removeAttribute("aria-describedby");
  if (errorId) {
    control.setAttribute("aria-invalid", "true");
    control.dataset.fieldInvalid = "1";
  } else {
    // Only take back an aria-invalid this field set, not one the control manages itself (a
    // DecimalInput that refused a key, data-refused).
    if (control.dataset.fieldInvalid && control.dataset.refused === undefined)
      control.removeAttribute("aria-invalid");
    delete control.dataset.fieldInvalid;
  }
}

/**
 * A labelled form field. The label is tied to the first control inside it, whatever renders it
 * (a plain input, the custom Select / DatePicker trigger, a Toggle): the control gets an id if it
 * has none and the label's `for` points at it. A button control (custom selects) is also labelled
 * with `aria-labelledby="<label> <button>"`, so screen readers announce "Country, Canada".
 */
export function Field({
  label,
  required,
  children,
  full,
  hint,
  error,
}: {
  label: string;
  required?: boolean;
  children: ReactNode;
  full?: boolean;
  /** Short help shown under the control. */
  hint?: ReactNode;
  /** A validation message for this field, announced and tied to the control (WCAG 3.3.1). */
  error?: string | null;
}) {
  const reactId = useId();
  const labelId = `${reactId}-label`;
  const hintId = `${reactId}-hint`;
  const errorId = `${reactId}-error`;
  const ref = useRef<HTMLDivElement>(null);
  const [controlId, setControlId] = useState<string | undefined>(undefined);

  // Runs after every render: the control can change (conditional fields, a select that remounts).
  useIsoLayoutEffect(() => {
    const control = ref.current?.querySelector<HTMLElement>(CONTROL_SELECTOR);
    if (!control) {
      setControlId(undefined);
      return;
    }
    if (!control.id) control.id = `${reactId}-control`;
    if (
      control.tagName === "BUTTON" &&
      !control.hasAttribute("aria-label") &&
      !control.hasAttribute("aria-labelledby")
    ) {
      control.setAttribute("aria-labelledby", `${labelId} ${control.id}`);
    }
    describeControl(control, {
      hintId: hint ? hintId : null,
      errorId: error ? errorId : null,
      ownedIds: [hintId, errorId],
    });
    setControlId(control.id);
  });

  return (
    <div className={`field ${full ? "full" : ""}`} ref={ref}>
      <label id={labelId} htmlFor={controlId} className={required ? "req" : ""}>
        {label}
      </label>
      {children}
      {hint ? (
        <div className="field-hint" id={hintId}>
          {hint}
        </div>
      ) : null}
      {error ? (
        <div className="field-error" id={errorId} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}

/**
 * After a submit with errors: moves focus to the first invalid field (`aria-invalid="true"`) in
 * `root`, once React has rendered the messages (WCAG 3.3.1). Returns nothing; safe on the server.
 */
export function focusFirstInvalid(root?: ParentNode | null) {
  if (typeof window === "undefined") return;
  requestAnimationFrame(() => {
    const scope = root ?? document;
    scope.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  });
}

export function TextField({
  label,
  value,
  onChange,
  required,
  full,
  type = "text",
  placeholder,
  error,
  disabled,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  full?: boolean;
  disabled?: boolean;
  /** Short help shown under the control (see Field). */
  hint?: ReactNode;
  /**
   * Not "number": a number goes in a DecimalField (no "e" notation, no scroll-wheel changes). Not
   * "date": a date goes in a DatePicker (#504).
   */
  type?: "text" | "email" | "password" | "url" | "tel";
  placeholder?: string;
  /** A validation message for this field (see Field). */
  error?: string | null;
}) {
  return (
    <Field label={label} required={required} full={full} error={error} hint={hint}>
      <input
        className="input"
        type={type}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

/**
 * A labelled number: an amount, rate, percent, hours or count, typed into a DecimalInput with the
 * sign and digit rules of the field (src/client/components/decimal-input.tsx). The value is kept as
 * the text typed, normalized ("12,5" → "12.5").
 */
export function DecimalField({
  label,
  value,
  onChange,
  required,
  full,
  placeholder,
  error,
  currency,
  ...rules
}: DecimalRules & {
  label: string;
  /** The currency of a money field: shown formatted when it isn't focused (#663). */
  currency?: string | null;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  full?: boolean;
  placeholder?: string;
  /** A validation message for this field (see Field). */
  error?: string | null;
}) {
  return (
    <Field label={label} required={required} full={full} error={error}>
      <DecimalInput
        className="input"
        {...rules}
        currency={currency}
        value={value}
        placeholder={placeholder}
        onValueChange={(_, text) => onChange(text)}
      />
    </Field>
  );
}

export function FormShell({
  title,
  onCancel,
  onSave,
  saving,
  saveLabel = "Save",
  extraActions,
  children,
  unsavedValues,
  unsavedMessage = "Leave this page? Your changes haven't been saved.",
}: {
  title: string;
  onCancel: () => void;
  onSave: () => unknown;
  saving?: boolean;
  saveLabel?: string;
  extraActions?: ReactNode;
  children: ReactNode;
  /**
   * The form's values: when given, leaving with changes that aren't saved asks first (#539), and
   * the browser asks before closing or reloading the tab.
   */
  unsavedValues?: unknown;
  unsavedMessage?: string;
}) {
  const unsaved = useUnsavedChanges(unsavedValues);
  const guarded = unsavedValues !== undefined;
  return (
    <div style={{ display: "contents" }} {...(guarded ? unsaved.captureProps : {})}>
      {guarded ? <UnsavedChangesGuard isDirty={unsaved.isDirty} message={unsavedMessage} /> : null}
      <PageHeader
        title={title}
        actions={
          <>
            <button className="btn" onClick={onCancel}>
              Cancel
            </button>
            {extraActions}
            <button
              className="btn primary"
              onClick={() => void unsaved.whileSaving(onSave)}
              disabled={saving}
            >
              {saving ? "Saving…" : saveLabel}
            </button>
          </>
        }
      />
      <section className="card pad">{children}</section>
    </div>
  );
}

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) =>
      !el.hasAttribute("inert") && (el.offsetParent !== null || el === document.activeElement),
  );
}

/**
 * The dimmed page behind a dialog. A click on it closes the dialog, but only when the press also
 * started on it: a text-selection drag that starts inside the dialog and ends out here makes the
 * browser fire `click` on the backdrop (the nearest element holding both ends), and that must not
 * close the dialog and lose what was typed (#644). Leave `onClose` out to keep the dialog open.
 */
export function ModalBackdrop({
  onClose,
  className = "modal-overlay",
  children,
  ...rest
}: {
  onClose?: () => void;
  className?: string;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "className" | "children" | "onMouseDown" | "onClick">) {
  const pressedOnBackdrop = useRef(false);
  return (
    <div
      {...rest}
      className={className}
      onMouseDown={(e) => {
        pressedOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const close = pressedOnBackdrop.current && e.target === e.currentTarget;
        pressedOnBackdrop.current = false;
        if (close) onClose?.();
      }}
    >
      {children}
    </div>
  );
}

/**
 * The dialog box itself: role="dialog" + aria-modal. Focus moves into it on open, Tab / Shift+Tab
 * stay inside, Escape closes it, and focus returns to whatever opened it. It's labelled by
 * `aria-label` / `aria-labelledby` when given, else by its first heading. Use it for every
 * `.modal` (and drawers), inside whatever backdrop the screen uses; `Modal` wraps it with the
 * standard header and footer.
 */
export function DialogBox({
  onClose,
  className = "modal",
  children,
  ...rest
}: {
  onClose: () => void;
  className?: string;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "className" | "children" | "role" | "onKeyDown">) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const onCloseRef = useRef(onClose);
  useIsoLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.hasAttribute("aria-label") && !dialog.hasAttribute("aria-labelledby")) {
      const heading = dialog.querySelector<HTMLElement>("h1, h2, h3, h4");
      if (heading) {
        heading.id ||= headingId;
        dialog.setAttribute("aria-labelledby", heading.id);
      }
    }
    if (dialog && !dialog.contains(document.activeElement)) {
      // First field in the body, else the first control (the close button), else the dialog itself.
      const body = dialog.querySelector<HTMLElement>(".modal-body");
      const target = (body && focusableIn(body)[0]) ?? focusableIn(dialog)[0] ?? dialog;
      target.focus();
    }
    return () => {
      // Give focus back to the opener if it's still on the page.
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      // Let an open dropdown inside the dialog close first.
      if (e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t.closest(".ctl-pop") || t.getAttribute("aria-expanded") === "true") return;
      e.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (e.key !== "Tab" || !dialogRef.current) return;
    const items = focusableIn(dialogRef.current);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      {...rest}
      className={className || undefined}
      role="dialog"
      aria-modal="true"
      ref={dialogRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}

/** A standard dialog: backdrop, a titled header with a close button, a body and a footer. */
export function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const titleId = useId();
  return (
    <ModalBackdrop onClose={onClose}>
      <DialogBox onClose={onClose} aria-labelledby={titleId}>
        <div className="modal-head">
          <h3 id={titleId}>{title}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">{footer}</div>
      </DialogBox>
    </ModalBackdrop>
  );
}
