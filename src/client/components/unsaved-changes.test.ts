// The invoice and estimate editors ask before leaving with unsaved changes (#523).
import { describe, expect, it } from "vite-plus/test";
import { createUnsavedChanges, shouldBlockLeave } from "./unsaved-changes";

describe("shouldBlockLeave", () => {
  const no = () => false;
  const yes = () => true;

  it("never asks when nothing changed", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices", false, "m", no)).toBe(false);
  });

  it("never asks for the same page (search params only)", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices/new", true, "m", no)).toBe(false);
  });

  it("stays when the person cancels, leaves when they confirm", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices", true, "m", no)).toBe(true);
    expect(shouldBlockLeave("/invoices/new", "/invoices", true, "m", yes)).toBe(false);
  });
});

describe("createUnsavedChanges", () => {
  const form = (initial: string) => {
    let value = initial;
    const t = createUnsavedChanges(() => value);
    return { t, set: (v: string) => (value = v) };
  };

  it("is dirty once the values change after the first interaction", () => {
    const { t, set } = form("a");
    expect(t.isDirty()).toBe(false);
    t.markStart();
    set("b");
    expect(t.isDirty()).toBe(true);
  });

  it("isn't dirty after a save that resolved true, while the old form is still on screen (#634)", async () => {
    const { t, set } = form("a");
    t.markStart();
    set("b");
    await t.whileSaving(async () => true);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.isDirty()).toBe(false);
    // Changed again: asks again.
    t.markStart();
    set("c");
    expect(t.isDirty()).toBe(true);
  });

  it("stays dirty after a save that failed", async () => {
    const { t, set } = form("a");
    t.markStart();
    set("b");
    await t.whileSaving(async () => false);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.isDirty()).toBe(true);
    await t.whileSaving(async () => undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.isDirty()).toBe(true);
    await expect(
      t.whileSaving(async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    await new Promise((r) => setTimeout(r, 0));
    expect(t.isDirty()).toBe(true);
  });

  it("doesn't block the save's own navigation", async () => {
    const { t, set } = form("a");
    t.markStart();
    set("b");
    let dirtyDuringSave: boolean | undefined;
    await t.whileSaving(() => {
      dirtyDuringSave = t.isDirty();
      return false;
    });
    expect(dirtyDuringSave).toBe(false);
  });
});
