import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const DSN = "https://0123456789abcdef@o123.ingest.example.com/456";

function fakeDocument(content: string | null) {
  return {
    querySelector: (selector: string) =>
      content !== null && selector === 'meta[name="freshbos-error-tracking"]'
        ? { getAttribute: () => content }
        : null,
  };
}

describe("browser error tracking", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("without the server's config, never loads the SDK or makes a request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", fakeDocument(null));
    const { startErrorTracking, errorTrackingConfigured, reportClientError } =
      await import("./error-tracking");
    const load = vi.fn();
    expect(await startErrorTracking(load)).toBeNull();
    reportClientError(new Error("boom"));
    expect(errorTrackingConfigured()).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("with the config, loads the SDK once and starts it with that config", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "document",
      fakeDocument(
        JSON.stringify({
          dsn: DSN,
          environment: "production",
          release: "r",
          sampleRate: 1,
          tracesSampleRate: 0,
        }),
      ),
    );
    const { startErrorTracking } = await import("./error-tracking");
    const sdk = { initBrowserSentry: vi.fn(), captureClientError: vi.fn() };
    const load = vi.fn(async () => sdk as never);
    await startErrorTracking(load);
    await startErrorTracking(load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(sdk.initBrowserSentry).toHaveBeenCalledWith(expect.objectContaining({ dsn: DSN }));
  });
});
