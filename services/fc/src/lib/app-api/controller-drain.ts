export function createControllerDrain() {
  let stopping = false;
  const timers: NodeJS.Timeout[] = [];
  const active = new Set<Promise<void>>();
  function schedule(task: () => Promise<void>, interval: number, failure: string) {
    let busy = false;
    function tick() {
      if (busy || stopping) return;
      busy = true;
      const pending = task().catch(() => {
        if (!stopping) console.error(failure);
      }).finally(() => {
        active.delete(pending);
        busy = false;
      });
      active.add(pending);
      return pending;
    }
    timers.push(setInterval(tick, interval).unref());
    void tick();
  }
  async function stop() {
    stopping = true;
    timers.forEach(clearInterval);
    await Promise.all(active);
  }
  return { schedule, stop };
}

export function createControllerShutdown(
  stop: () => Promise<void>, close: () => Promise<void>, onTimeout: () => void, graceMs = 25000,
) {
  let draining: Promise<void> | undefined;
  return function shutdown() {
    if (!draining) {
      const deadline = setTimeout(onTimeout, graceMs);
      // Let unrelated hooks finish naturally after draining. Keep the hard
      // deadline only if something else still holds the event loop open.
      draining = Promise.all([stop(), close()]).then(() => { deadline.unref(); });
    }
    return draining;
  };
}
