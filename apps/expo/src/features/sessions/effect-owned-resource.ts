/**
 * Ownership of one disposable resource created asynchronously inside a React
 * effect run.
 *
 * The detail route used to dispose `controller` — the state value captured by
 * the effect's closure — in its cleanup. That is the *previous* run's
 * controller (or null on the first run), never the one this run created, so
 * every re-run (team switch, MQTT client swap, route change) leaked a live
 * controller whose subscription kept calling `markSessionRead`, marking
 * sessions read that nobody was looking at.
 *
 * Each effect run makes one of these, `adopt`s what it creates, and calls
 * `release` from its cleanup. A resource adopted after `release` (the async
 * setup finished late) is disposed on the spot.
 */
export type EffectOwnedResource<T extends { dispose: () => unknown }> = {
  /** True once the effect run has been cleaned up. */
  readonly released: boolean;
  /** Take ownership. Returns false (and disposes it) if already released. */
  adopt: (resource: T) => boolean;
  /** Dispose whatever this run adopted. Idempotent. */
  release: () => void;
};

export function createEffectOwnedResource<T extends { dispose: () => unknown }>(): EffectOwnedResource<T> {
  let owned: T | null = null;
  let released = false;
  const dispose = (resource: T) => {
    try {
      void Promise.resolve(resource.dispose()).catch(() => {});
    } catch {
      // A failing dispose must not break the effect cleanup.
    }
  };
  return {
    get released() {
      return released;
    },
    adopt(resource) {
      if (released) {
        dispose(resource);
        return false;
      }
      if (owned && owned !== resource) dispose(owned);
      owned = resource;
      return true;
    },
    release() {
      if (released) return;
      released = true;
      const resource = owned;
      owned = null;
      if (resource) dispose(resource);
    },
  };
}
