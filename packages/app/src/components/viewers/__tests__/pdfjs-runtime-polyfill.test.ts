import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { installPdfjsRuntimePolyfills } from "@/components/viewers/pdfjs-runtime-polyfill";

function bareRuntime() {
  // Constructors that return the real objects but do not inherit the static
  // methods under test. `new` on these still yields a real Promise / URL.
  function PromiseWithoutStatics(
    executor: (
      resolve: (value: unknown) => void,
      reject: (reason?: unknown) => void,
    ) => void,
  ) {
    return new Promise(executor);
  }
  function URLWithoutParse(url: string | URL, base?: string | URL) {
    return base === undefined ? new URL(url) : new URL(url, base);
  }
  return {
    Promise: PromiseWithoutStatics as unknown as typeof Promise,
    URL: URLWithoutParse as unknown as typeof URL,
    Object: Object.create(null) as typeof Object,
  };
}

describe("pdf.js runtime polyfills", () => {
  it("adds the methods pdf.js 6 calls when the webview does not have them", async () => {
    const runtime = bareRuntime();
    installPdfjsRuntimePolyfills(runtime as never);

    const settled = runtime.Promise.withResolvers!();
    settled.resolve("ok");
    await expect(settled.promise).resolves.toBe("ok");

    await expect(runtime.Promise.try!(() => 7)).resolves.toBe(7);
    await expect(
      runtime.Promise.try!(() => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    await expect(runtime.Promise.try!(() => Promise.resolve("later"))).resolves.toBe("later");

    expect(runtime.URL.parse!("https://example.test/a")?.href).toBe("https://example.test/a");
    expect(runtime.URL.parse!("bad")).toBeNull();
    expect(runtime.Object.hasOwn!({ a: 1 }, "a")).toBe(true);
    expect(runtime.Object.hasOwn!({ a: 1 }, "b")).toBe(false);
  });

  it("leaves methods the runtime already has", () => {
    let called = false;
    const runtime = bareRuntime();
    runtime.Promise.try = (() => {
      called = true;
      return Promise.resolve(1);
    }) as typeof Promise.try;
    installPdfjsRuntimePolyfills(runtime as never);
    void runtime.Promise.try!(() => 0);
    expect(called).toBe(true);
  });

  it("adds typed-array hex and base64, which pdf.js uses while opening a file", () => {
    // The module installs these on the real constructors when they are missing.
    const hello = new Uint8Array([72, 101, 108, 108, 111]);
    expect(hello.toHex()).toBe("48656c6c6f");
    expect(hello.toBase64()).toBe("SGVsbG8=");
    expect(hello.toBase64({ omitPadding: true })).toBe("SGVsbG8");
    expect(new Uint8Array([0x0a, 0xff]).toHex()).toBe("0aff");
    expect(Array.from(Uint8Array.fromBase64("SGVsbG8="))).toEqual([72, 101, 108, 108, 111]);
    // Node's own fromBase64 throws its SyntaxError; under jsdom that is a
    // different constructor from the one this file sees, so match by name.
    expect(() => Uint8Array.fromBase64("@@@@")).toThrow(/base64/i);
  });

  it("adds Map.getOrInsertComputed, which pdf.js calls while opening a page", () => {
    class Store {
      #values = new Map<unknown, unknown>();
      has(key: unknown) {
        return this.#values.has(key);
      }
      get(key: unknown) {
        return this.#values.get(key);
      }
      set(key: unknown, value: unknown) {
        this.#values.set(key, value);
      }
      getOrInsert?(key: unknown, value: unknown): unknown;
      getOrInsertComputed?(key: unknown, callbackfn: (key: unknown) => unknown): unknown;
    }
    const runtime = bareRuntime() as ReturnType<typeof bareRuntime> & {
      Map: typeof Store;
      WeakMap: typeof Store;
    };
    runtime.Map = Store;
    runtime.WeakMap = Store;
    installPdfjsRuntimePolyfills(runtime as never);

    const store = new Store();
    expect(store.getOrInsert!("a", 1)).toBe(1);
    expect(store.getOrInsert!("a", 2)).toBe(1);
    let calls = 0;
    expect(
      store.getOrInsertComputed!("b", () => {
        calls += 1;
        return 3;
      }),
    ).toBe(3);
    expect(
      store.getOrInsertComputed!("b", () => {
        calls += 1;
        return 4;
      }),
    ).toBe(3);
    expect(calls).toBe(1);
    expect(() =>
      store.getOrInsertComputed!("c", () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.has("c")).toBe(false);
  });

  it("loads the polyfill before the pdf.js worker module", () => {
    const entry = fs.readFileSync(
      path.resolve("src/components/viewers/pdf.worker-entry.ts"),
      "utf8",
    );
    const viewer = fs.readFileSync(
      path.resolve("src/components/viewers/PDFViewer.tsx"),
      "utf8",
    );
    const polyImport = entry.indexOf('import "./pdfjs-runtime-polyfill"');
    const workerImport = entry.indexOf('import "pdfjs-dist/build/pdf.worker.min.mjs"');
    expect(polyImport).toBeGreaterThan(-1);
    expect(polyImport).toBeLessThan(workerImport);
    const viewerPoly = viewer.indexOf('import "./pdfjs-runtime-polyfill"');
    const viewerPdf = viewer.indexOf('from "react-pdf"');
    expect(viewerPoly).toBeGreaterThan(-1);
    expect(viewerPoly).toBeLessThan(viewerPdf);
    expect(viewer).toContain("pdf.worker-entry?worker&url");
  });
});
