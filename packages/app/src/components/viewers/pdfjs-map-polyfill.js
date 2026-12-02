/**
 * pdf.js 6 calls `Map.prototype.getOrInsertComputed` while opening a page.
 * The desktop app renders in WKWebView, which does not implement that method
 * yet, so the page request throws and the viewer never leaves its spinner.
 * Chrome has the method; this only fills it in where it is missing.
 *
 * The same source is imported as text and run inside the PDF worker, which
 * is a separate realm and does not see a polyfill installed on the page.
 */
export function installPdfjsMapMethods(Ctor) {
  if (typeof Ctor !== "function" || !Ctor.prototype) return;
  const proto = Ctor.prototype;
  if (typeof proto.getOrInsert !== "function") {
    Object.defineProperty(proto, "getOrInsert", {
      configurable: true,
      writable: true,
      value(key, value) {
        if (!this.has(key)) this.set(key, value);
        return this.get(key);
      },
    });
  }
  if (typeof proto.getOrInsertComputed !== "function") {
    Object.defineProperty(proto, "getOrInsertComputed", {
      configurable: true,
      writable: true,
      value(key, callbackfn) {
        if (!this.has(key)) {
          // Insert only after the callback returns, so a throw leaves the map unchanged.
          const value = callbackfn(key);
          this.set(key, value);
        }
        return this.get(key);
      },
    });
  }
}

installPdfjsMapMethods(typeof Map === "function" ? Map : undefined);
installPdfjsMapMethods(typeof WeakMap === "function" ? WeakMap : undefined);
