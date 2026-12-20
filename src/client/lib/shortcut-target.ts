/**
 * Keyboard shortcuts (`?`, `g i`, `c i`…) stay out of the way while focus is on something that
 * takes keys itself: a field, a button, a link, a menu (#523). They work from the page body.
 */
const IGNORED_TAGS = new Set(["input", "textarea", "select", "button", "a", "summary", "option"]);
const IGNORED_ROLES = new Set([
  "button",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "textbox",
  "slider",
  "spinbutton",
]);

interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

export function shortcutIgnoredFor(target: EventTarget | null | undefined): boolean {
  const el = target as TargetLike | null | undefined;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  if (IGNORED_TAGS.has(el.tagName.toLowerCase())) return true;
  const role = el.getAttribute?.("role");
  return Boolean(role && IGNORED_ROLES.has(role));
}
