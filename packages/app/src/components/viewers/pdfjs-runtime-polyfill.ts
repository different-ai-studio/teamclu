/**
 * pdf.js 6 calls a handful of methods esbuild will not rewrite. The desktop
 * build target (`safari13` on macOS and Linux, `chrome105` on Windows) only
 * downlevels syntax, and a WebKit that can run the rest of the app can still
 * lack these. Without them, opening any PDF throws inside the worker and the
 * viewer can only say the file failed. `Map.prototype.getOrInsertComputed` is
 * the one that leaves the desktop viewer on its spinner: pdf.js 6 calls it
 * while opening a page, and WKWebView throws.
 *
 * `installPdfjsRuntimePolyfills` runs on the page, before react-pdf is
 * imported. The worker is a separate realm, so `pdf.worker-entry.ts` imports
 * this module again inside the worker bundle.
 */

type PromiseWithResolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

// Our own shapes, not `typeof Promise` / `typeof Uint8Array`. Those pick up the
// lib's native signatures when the type checker is newer than the webview, and
// a polyfill that only covers what pdf.js calls does not match them.
type PromiseCtor = {
  new <T>(
    executor: (
      resolve: (value: T | PromiseLike<T>) => void,
      reject: (reason?: unknown) => void,
    ) => void,
  ): Promise<T>;
  withResolvers?: <T>() => PromiseWithResolvers<T>;
  try?: <T>(
    callback: (...args: never[]) => T | PromiseLike<T>,
    ...args: never[]
  ) => Promise<T>;
};

type UrlCtor = typeof URL & {
  parse?: (url: string | URL, base?: string | URL) => URL | null;
};

type MapLikeCtor = {
  prototype: {
    has: (key: unknown) => boolean;
    get: (key: unknown) => unknown;
    set: (key: unknown, value: unknown) => unknown;
    getOrInsert?: (key: unknown, value: unknown) => unknown;
    getOrInsertComputed?: (key: unknown, callbackfn: (key: unknown) => unknown) => unknown;
  };
};

export interface PdfjsRuntime {
  Promise: PromiseCtor;
  URL: UrlCtor;
  Object: typeof Object & {
    hasOwn?: (object: object, property: PropertyKey) => boolean;
  };
  Uint8Array?: TypedArrayCtor;
  Map?: MapLikeCtor;
  WeakMap?: MapLikeCtor;
}

type TypedArrayCtor = {
  new (length: number): Uint8Array;
  new (values: ArrayLike<number>): Uint8Array;
  prototype: TypedArrayProto;
  fromBase64?: (input: string, options?: Base64Options) => Uint8Array;
};

type TypedArrayProto = {
  toHex?: (this: ArrayLike<number>) => string;
  toBase64?: (this: ArrayLike<number>, options?: Base64Options) => string;
};

interface Base64Options {
  alphabet?: "base64" | "base64url";
  omitPadding?: boolean;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const HEX = "0123456789abcdef";

/**
 * pdf.js 6 calls these while opening a page. Insert only when the key is
 * absent, and only after `callbackfn` returns — a throw must not insert.
 */
function installMapMethods(Ctor: MapLikeCtor | undefined): void {
  if (!Ctor?.prototype) return;
  const proto = Ctor.prototype;
  if (typeof proto.getOrInsert !== "function") {
    proto.getOrInsert = function getOrInsert(
      this: MapLikeCtor["prototype"],
      key: unknown,
      value: unknown,
    ): unknown {
      if (!this.has(key)) this.set(key, value);
      return this.get(key);
    };
  }
  if (typeof proto.getOrInsertComputed !== "function") {
    proto.getOrInsertComputed = function getOrInsertComputed(
      this: MapLikeCtor["prototype"],
      key: unknown,
      callbackfn: (key: unknown) => unknown,
    ): unknown {
      if (!this.has(key)) {
        const value = callbackfn(key);
        this.set(key, value);
      }
      return this.get(key);
    };
  }
}

function alphabetFor(options?: Base64Options): string {
  return options?.alphabet === "base64url" ? BASE64URL : BASE64;
}

/**
 * Fingerprints call `Uint8Array#toHex` while the document is opening, and a
 * few embedded streams use the base64 pair. Same story as `Promise.try`:
 * present in current Chromium, missing on WebKit builds this app still runs.
 */
function installTypedArrayBase64(Ctor: TypedArrayCtor): void {
  const proto = Ctor.prototype as TypedArrayProto;

  if (typeof proto.toHex !== "function") {
    proto.toHex = function toHex(this: ArrayLike<number>): string {
      let out = "";
      for (let i = 0; i < this.length; i++) {
        const byte = this[i] ?? 0;
        out += HEX[byte >> 4]! + HEX[byte & 0x0f]!;
      }
      return out;
    };
  }

  if (typeof proto.toBase64 !== "function") {
    proto.toBase64 = function toBase64(this: ArrayLike<number>, options?: Base64Options): string {
      const alphabet = alphabetFor(options);
      let out = "";
      for (let i = 0; i < this.length; i += 3) {
        const a = this[i] ?? 0;
        const b = i + 1 < this.length ? (this[i + 1] ?? 0) : 0;
        const c = i + 2 < this.length ? (this[i + 2] ?? 0) : 0;
        const triple = (a << 16) | (b << 8) | c;
        out += alphabet[(triple >> 18) & 63];
        out += alphabet[(triple >> 12) & 63];
        out += i + 1 < this.length ? alphabet[(triple >> 6) & 63] : "=";
        out += i + 2 < this.length ? alphabet[triple & 63] : "=";
      }
      return options?.omitPadding ? out.replace(/=+$/, "") : out;
    };
  }

  if (typeof Ctor.fromBase64 !== "function") {
    Ctor.fromBase64 = (input: string, options?: Base64Options): Uint8Array => {
      const alphabet = alphabetFor(options);
      const map = new Uint8Array(128);
      map.fill(255);
      for (let i = 0; i < alphabet.length; i++) map[alphabet.charCodeAt(i)] = i;
      const clean = input.replace(/\s/g, "").replace(/=+$/, "");
      const bytes: number[] = [];
      let buffer = 0;
      let bits = 0;
      for (let i = 0; i < clean.length; i++) {
        const value = map[clean.charCodeAt(i)] ?? 255;
        if (value === 255) throw new SyntaxError("Invalid base64");
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          bytes.push((buffer >> bits) & 0xff);
        }
      }
      return new Ctor(bytes);
    };
  }
}

export function installPdfjsRuntimePolyfills(
  runtime: PdfjsRuntime = globalThis as unknown as PdfjsRuntime,
): void {
  const PromiseCtor = runtime.Promise;
  if (typeof PromiseCtor.withResolvers !== "function") {
    PromiseCtor.withResolvers = function withResolvers<T>(): PromiseWithResolvers<T> {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new PromiseCtor<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
  }

  if (typeof PromiseCtor.try !== "function") {
    PromiseCtor.try = function promiseTry<T>(
      callback: (...args: never[]) => T | PromiseLike<T>,
      ...args: never[]
    ): Promise<T> {
      return new PromiseCtor<T>((resolve, reject) => {
        try {
          resolve(callback(...args));
        } catch (error) {
          reject(error);
        }
      });
    };
  }

  const UrlCtor = runtime.URL;
  if (typeof UrlCtor.parse !== "function") {
    UrlCtor.parse = (url: string | URL, base?: string | URL): URL | null => {
      try {
        return base === undefined ? new UrlCtor(url) : new UrlCtor(url, base);
      } catch {
        return null;
      }
    };
  }

  const ObjectCtor = runtime.Object;
  if (typeof ObjectCtor.hasOwn !== "function") {
    ObjectCtor.hasOwn = (object: object, property: PropertyKey): boolean =>
      Object.prototype.hasOwnProperty.call(object, property);
  }

  if (runtime.Uint8Array) installTypedArrayBase64(runtime.Uint8Array);
  installMapMethods(runtime.Map);
  installMapMethods(runtime.WeakMap);
}

installPdfjsRuntimePolyfills();
