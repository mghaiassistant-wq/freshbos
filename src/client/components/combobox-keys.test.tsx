import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { FreeTextCombobox, filterFreeTextOptions, handleFreeTextKey } from "./inputs";
import type { Option } from "./inputs";
import { Field } from "./form-bits";

const options: Option[] = [
  { id: "item-1", value: "Design", label: "Design", sublabel: "UI work — $120.00" },
  { id: "item-2", value: "Hosting", label: "Hosting", sublabel: "Monthly care — $250.00" },
  { id: "item-3", value: "Strategy", label: "Strategy" },
];

function press(
  key: string,
  state: { open: boolean; active: number; selectedIndex?: number; items?: Option[] },
  extra: { isComposing?: boolean; keyCode?: number } = {},
) {
  let { open, active } = state;
  let picked: Option | null = null;
  let prevented = false;
  let stopped = false;
  handleFreeTextKey(
    {
      key,
      keyCode: extra.keyCode,
      nativeEvent: extra.isComposing ? { isComposing: true } : undefined,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    },
    {
      open,
      active,
      items: state.items ?? options,
      selectedIndex: state.selectedIndex ?? -1,
      setOpen: (v) => {
        open = v;
      },
      setActive: (v) => {
        active = v;
      },
      onPick: (item) => {
        picked = item;
      },
    },
  );
  return { open, active, picked, prevented, stopped };
}

describe("FreeTextCombobox key handling", () => {
  it("opens on arrows when closed and navigates rows when open", () => {
    expect(press("ArrowDown", { open: false, active: -1 })).toMatchObject({
      open: true,
      active: 0,
      prevented: true,
    });
    expect(press("ArrowDown", { open: false, active: -1, selectedIndex: 1 })).toMatchObject({
      open: true,
      active: 1,
    });
    expect(press("ArrowUp", { open: false, active: -1 })).toMatchObject({ open: true, active: 2 });
    expect(press("ArrowDown", { open: false, active: -1, items: [] })).toMatchObject({
      open: false,
      prevented: false,
    });

    expect(press("ArrowDown", { open: true, active: -1 })).toMatchObject({ active: 0 });
    expect(press("ArrowDown", { open: true, active: 2 })).toMatchObject({ active: 2 });
    expect(press("ArrowUp", { open: true, active: 0 })).toMatchObject({ active: -1 });
    expect(press("ArrowUp", { open: true, active: -1 })).toMatchObject({ active: 2 });
    expect(press("End", { open: true, active: 0 })).toMatchObject({ active: 2, prevented: true });
    expect(press("Home", { open: true, active: 2 })).toMatchObject({ active: 0, prevented: true });
    // Keep Home/End for caret movement when no row is highlighted.
    expect(press("End", { open: true, active: -1 })).toMatchObject({ prevented: false });
  });

  it("picks on Enter when highlighted, keeps typed text when not, and closes on Escape/Tab", () => {
    expect(press("Enter", { open: true, active: 1 })).toMatchObject({
      open: false,
      active: -1,
      picked: options[1],
      prevented: true,
    });
    expect(press("Enter", { open: true, active: -1 })).toMatchObject({
      open: false,
      active: -1,
      picked: null,
      prevented: true,
    });
    expect(press("Enter", { open: false, active: -1 })).toMatchObject({ prevented: false });
    expect(press("Escape", { open: true, active: 1 })).toMatchObject({
      open: false,
      active: -1,
      prevented: true,
      stopped: true,
    });
    expect(press("Tab", { open: true, active: 1 })).toMatchObject({
      open: false,
      active: -1,
      picked: null,
      prevented: false,
    });
  });

  it("ignores keys while an IME is composing", () => {
    expect(press("ArrowDown", { open: true, active: -1 }, { isComposing: true })).toMatchObject({
      open: true,
      active: -1,
      prevented: false,
    });
    expect(press("Enter", { open: true, active: 0 }, { isComposing: true })).toMatchObject({
      open: true,
      active: 0,
      picked: null,
      prevented: false,
    });
    expect(press("Enter", { open: true, active: 0 }, { keyCode: 229 })).toMatchObject({
      open: true,
      active: 0,
      picked: null,
      prevented: false,
    });
  });
});

describe("filterFreeTextOptions and markup", () => {
  it("shows all options while browsing and filters case-insensitively while typing", () => {
    expect(filterFreeTextOptions(options, "Design", false)).toEqual(options);
    expect(filterFreeTextOptions(options, "hos", true).map((o) => o.value)).toEqual(["Hosting"]);
    expect(filterFreeTextOptions(options, "$120", true).map((o) => o.value)).toEqual(["Design"]);
    expect(filterFreeTextOptions(options, "Unlisted", true)).toEqual([]);
  });

  it("renders a combobox input that keeps unlisted text and hides the toggle when empty", () => {
    const html = renderToStaticMarkup(
      <Field label="Vendor" required>
        <FreeTextCombobox
          id="bill-vendor"
          value="Northstar Plumbing"
          options={options}
          onChange={() => {}}
        />
      </Field>,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('value="Northstar Plumbing"');
    expect(html).toContain('aria-label="Show suggestions"');

    const empty = renderToStaticMarkup(
      <FreeTextCombobox value="" options={[]} onChange={() => {}} />,
    );
    expect(empty).not.toContain("Show suggestions");
  });
});
