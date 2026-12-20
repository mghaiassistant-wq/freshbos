import { describe, expect, it } from "vite-plus/test";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import type { RoleName } from "../../shared/roles";
import { availableShortcuts, shortcutForChord } from "./shortcuts";
import type { SessionPermissions } from "./session";

function permsFor(role: RoleName): SessionPermissions {
  const def = ROLE_DEFINITIONS[role];
  return { role, level: def.level, modules: def.modules, capabilities: def.capabilities };
}

const chords = (role: RoleName) => availableShortcuts(permsFor(role)).map((s) => s.keys.join(" "));

describe("keyboard shortcuts", () => {
  it("gives the owner every shortcut, including new project and online payments", () => {
    const keys = chords("owner");
    expect(keys).toContain("c j");
    expect(keys).toContain("g o");
    expect(shortcutForChord(permsFor("owner"), "c", "j")?.to).toBe("/projects/new");
    expect(shortcutForChord(permsFor("owner"), "g", "o")?.to).toBe("/online-payments");
  });

  it("hides create chords from an accountant, who reads invoices but can't create them", () => {
    const accountant = permsFor("accountant");
    expect(accountant.modules.invoices).toBe(true);
    expect(chords("accountant")).toContain("g i");
    expect(chords("accountant")).not.toContain("c i");
    expect(shortcutForChord(accountant, "c", "i")).toBeUndefined();
  });

  it("hides New Project and New Client from roles that only work on assigned projects", () => {
    for (const role of ["employee", "contractor"] as const) {
      const keys = chords(role);
      expect(keys).not.toContain("c j");
      expect(keys).not.toContain("c c");
      expect(keys).not.toContain("c i");
    }
  });

  it("keeps a module's go-to chord only when the role has the module", () => {
    const contractor = permsFor("contractor");
    for (const shortcut of availableShortcuts(contractor)) {
      expect(contractor.modules[shortcut.moduleKey]).toBe(true);
    }
  });
});
