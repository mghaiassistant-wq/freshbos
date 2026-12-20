// Dropdown menus follow the WAI-ARIA menu button pattern: arrows wrap, Home / End jump.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { Dropdown, nextMenuIndex } from "./ui";

describe("menu keys", () => {
  it("moves down and up through the items, wrapping at the ends", () => {
    expect(nextMenuIndex("ArrowDown", 0, 3)).toBe(1);
    expect(nextMenuIndex("ArrowDown", 2, 3)).toBe(0);
    expect(nextMenuIndex("ArrowUp", 0, 3)).toBe(2);
    expect(nextMenuIndex("ArrowUp", 2, 3)).toBe(1);
    // From the trigger (no item focused): down goes to the first, up to the last.
    expect(nextMenuIndex("ArrowDown", -1, 3)).toBe(0);
    expect(nextMenuIndex("ArrowUp", -1, 3)).toBe(2);
  });

  it("goes to the first item on Home and the last on End", () => {
    expect(nextMenuIndex("Home", 2, 4)).toBe(0);
    expect(nextMenuIndex("End", 0, 4)).toBe(3);
  });

  it("leaves other keys and empty menus alone", () => {
    expect(nextMenuIndex("Enter", 0, 3)).toBeNull();
    expect(nextMenuIndex("a", 0, 3)).toBeNull();
    expect(nextMenuIndex("ArrowDown", -1, 0)).toBeNull();
  });

  it("a Dropdown's trigger says it opens a menu", () => {
    const html = renderToStaticMarkup(
      <Dropdown label="More Actions">
        <button type="button">Export</button>
      </Dropdown>,
    );
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
  });
});
