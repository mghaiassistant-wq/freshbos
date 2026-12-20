// A number field whose text can't be saved says so on the element, so Save, Send and Charge stop
// there (src/client/lib/refused-amount.ts, #717).
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { DecimalInput } from "./decimal-input";

const html = (props: Partial<Parameters<typeof DecimalInput>[0]>) =>
  renderToStaticMarkup(<DecimalInput value="" onValueChange={() => {}} {...props} />);

describe("DecimalInput validity (#717)", () => {
  it("marks text with too many decimals as refused, with the reason", () => {
    const out = html({ value: "77.777", maxDecimals: 2 });
    expect(out).toContain('data-refused="Up to 2 decimals."');
    expect(out).toContain('aria-invalid="true"');
  });

  it("leaves a good amount alone", () => {
    const out = html({ value: "77.77", maxDecimals: 2 });
    expect(out).not.toContain("data-refused");
    expect(out).not.toContain("aria-invalid");
  });

  it("takes a money field's decimals from its currency", () => {
    expect(html({ value: "1.250", currency: "KWD" })).not.toContain("data-refused");
    expect(html({ value: "1.2505", currency: "KWD" })).toContain(
      'data-refused="Up to 3 decimals."',
    );
    expect(html({ value: "1.5", currency: "JPY" })).toContain("data-refused");
  });
});
