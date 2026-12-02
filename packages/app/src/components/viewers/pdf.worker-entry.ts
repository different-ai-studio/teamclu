/**
 * Module-worker entry for pdf.js.
 *
 * Pointing `workerSrc` at `pdf.worker.min.mjs` copies that file through as-is.
 * It then runs with no polyfills, so a webview missing `Promise.try` or
 * `URL.parse` fails every open. Importing it from here lets Vite bundle the
 * worker for real, with the polyfill evaluated first (import order).
 */
import "./pdfjs-runtime-polyfill";
import "pdfjs-dist/build/pdf.worker.min.mjs";
