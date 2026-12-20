// Field ties its validation message to the control (issue #416, WCAG 3.3.1 / 1.3.1).
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { describeControl, Field, TextField } from "./form-bits";

/** Just enough of an element for describeControl. */
function fakeControl(attrs: Record<string, string> = {}) {
  const map = new Map(Object.entries(attrs));
  return {
    dataset: {} as DOMStringMap,
    getAttribute: (k: string) => map.get(k) ?? null,
    setAttribute: (k: string, v: string) => void map.set(k, v),
    removeAttribute: (k: string) => void map.delete(k),
    attrs: map,
  };
}

describe("Field errors", () => {
  it("renders the message as an announced alert with an id", () => {
    const html = renderToStaticMarkup(
      <Field label="Email" error="Enter a valid email address.">
        <input />
      </Field>,
    );
    expect(html).toMatch(/<div class="field-error" id="[^"]+-error" role="alert">Enter a valid/);
    expect(
      renderToStaticMarkup(<TextField label="Name" value="" onChange={() => {}} />),
    ).not.toContain("field-error");
  });

  it("TextField passes its error to the Field", () => {
    const html = renderToStaticMarkup(
      <TextField label="Name" value="" onChange={() => {}} error="Enter an item name." />,
    );
    expect(html).toContain('role="alert">Enter an item name.</div>');
  });

  it("marks the control invalid and describes it by the message", () => {
    const control = fakeControl({ "aria-describedby": "own-help" });
    const ids = { ownedIds: ["f-hint", "f-error"] };
    describeControl(control, { ...ids, hintId: "f-hint", errorId: "f-error" });
    expect(control.attrs.get("aria-invalid")).toBe("true");
    expect(control.attrs.get("aria-describedby")).toBe("own-help f-hint f-error");

    // Fixed: the error goes, the control's own description and the hint stay.
    describeControl(control, { ...ids, hintId: "f-hint", errorId: null });
    expect(control.attrs.has("aria-invalid")).toBe(false);
    expect(control.attrs.get("aria-describedby")).toBe("own-help f-hint");

    describeControl(control, { ...ids, hintId: null, errorId: null });
    expect(control.attrs.get("aria-describedby")).toBe("own-help");
  });

  it("keeps a number field invalid while it is refusing a key", () => {
    const control = fakeControl();
    const ids = { ownedIds: ["f-hint", "f-error"], hintId: null };
    describeControl(control, { ...ids, errorId: "f-error" });
    control.dataset.refused = "";
    describeControl(control, { ...ids, errorId: null });
    expect(control.attrs.get("aria-invalid")).toBe("true");
  });

  it("leaves an aria-invalid the control set itself", () => {
    const control = fakeControl({ "aria-invalid": "true" });
    describeControl(control, { ownedIds: ["h", "e"], hintId: null, errorId: null });
    expect(control.attrs.get("aria-invalid")).toBe("true");
    expect(control.attrs.has("aria-describedby")).toBe(false);
  });
});
