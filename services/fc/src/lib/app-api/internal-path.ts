const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Validate the literal registration, never a normalized URL or request query. */
export function isApigOperation(method: string, path: string): boolean {
  return methods.has(method) && typeof path === 'string' && path.length <= 512 &&
    path !== '/internal/api/health' && path !== '/internal/api/v1/teamclu-readiness' &&
    /^\/internal\/api\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(path) &&
    !path.split('/').some(segment => segment === '.' || segment === '..');
}

const namespace = /^\/internal\/api(?:\/|$)/i;

/** Public ingress also covers bare prefixes and ambiguous router interpretations. */
export function isInternalPath(path: string, remainingDecodes = 3): boolean {
  try {
    // A later decoding pass may introduce a traversal out of a protected path.
    // Check both the literal namespace and the final normalized destination.
    const normalized = path.replace(/[\\/]+/g, "/");
    if (namespace.test(normalized)) return true;
    // Routers may drop matrix parameters before decoding a separator inside
    // the value. Check that interpretation at each bounded decoding layer.
    if (/;|%3b/i.test(path)) {
      const stripped = path.replace(/(?:;|%3b)[^/]*/gi, "");
      if (isInternalPath(stripped, remainingDecodes)) return true;
      // Other routers recognize backslashes as separators before stripping.
      if (path.includes("\\") && isInternalPath(path.replace(/\\/g, "/"), remainingDecodes)) return true;
    }
    if (/%[0-9a-f]{2}/i.test(path)) {
      return remainingDecodes === 0 || isInternalPath(decodeURIComponent(path), remainingDecodes - 1);
    }
    const canonical = new URL("https://internal.invalid" + normalized);
    return namespace.test(canonical.pathname);
  } catch { return true; }
}
