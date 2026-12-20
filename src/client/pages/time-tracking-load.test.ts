// The Day, Week and Month views show the failed load with Retry, not an empty day (#540), and a
// loading state while a failing load is still being retried (#660).
import { describe, expect, it } from "vite-plus/test";
import { windowLoadFailed, windowLoading } from "./time-tracking";

describe("windowLoadFailed", () => {
  it("is true only when the load failed and no entries are shown", () => {
    expect(windowLoadFailed({ isError: true, data: undefined })).toBe(true);
    expect(windowLoadFailed({ isError: false, data: undefined })).toBe(false);
    expect(windowLoadFailed({ isError: false, data: [] })).toBe(false);
    // A refresh that fails keeps the entries already on screen.
    expect(windowLoadFailed({ isError: true, data: [] })).toBe(false);
  });
});

describe("windowLoading", () => {
  it("is true until entries arrive or the retries give up", () => {
    // Still loading (or retrying a failed request): not an empty day.
    expect(windowLoading({ isError: false, data: undefined })).toBe(true);
    expect(windowLoading({ isError: true, data: undefined })).toBe(false);
    expect(windowLoading({ isError: false, data: [] })).toBe(false);
    expect(windowLoading({ isError: true, data: [] })).toBe(false);
  });

  it("is true while another window loads and the previous window's entries stand in", () => {
    expect(windowLoading({ isError: false, data: [], isPlaceholderData: true })).toBe(true);
    expect(windowLoadFailed({ isError: true, data: [], isPlaceholderData: true })).toBe(true);
  });
});
