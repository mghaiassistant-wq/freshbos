// The profile's "apply the new rate to existing projects" choice (#559, #728).
import { describe, expect, it } from "vite-plus/test";
import { applyRatesLabel } from "./misc";

describe("applyRatesLabel", () => {
  it("counts the projects", () => {
    expect(applyRatesLabel({ projects: 1, hadNoRate: false })).toContain(
      "their 1 existing project.",
    );
    expect(applyRatesLabel({ projects: 3, hadNoRate: false })).toContain(
      "their 3 existing projects",
    );
  });

  it("says a member who had no rate is billed at the project's rate without it", () => {
    expect(applyRatesLabel({ projects: 2, hadNoRate: true })).toContain(
      "billed at the project's rate",
    );
  });
});
