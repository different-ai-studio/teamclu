import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { bashCountdownFraction } from "./bash-countdown";

/** How long the running command keeps the plain breathing light before it becomes a bar. */
const REVEAL_AFTER_MS = 5_000;

/**
 * The status light of an in-flight shell call. For the first five seconds it
 * is the same green breathing dot as every other running tool. The countdown
 * is already running; at five seconds the dot eases into an emerald bar.
 * The ping stays on the dot. Once it is a bar, only the remaining fill
 * breathes, so the empty part of the track stays visible and the bar can move.
 *
 * Width of the fill is not used: a short bar only moves a fraction of a pixel
 * per frame, and setting width snaps to a whole pixel. Transform stays off
 * React's style prop so a streaming re-render cannot put the bar back.
 */
export function BashCountdownMeter({
  timeoutSecs,
  startMs,
  statusLabel = "Running",
}: {
  timeoutSecs: number;
  startMs: number;
  statusLabel?: string;
}) {
  const { t } = useTranslation();
  const meterRef = useRef<HTMLSpanElement>(null);
  const fillRef = useRef<HTMLSpanElement>(null);
  const meterLabel = t("chat.toolCall.command.timeoutMeter", "Command timeout");

  useLayoutEffect(() => {
    const meter = meterRef.current;
    const fill = fillRef.current;
    if (!meter || !fill) return;
    let raf = 0;
    let shownSeconds = -1;
    let revealed = false;
    const apply = (now: number) => {
      const fraction = bashCountdownFraction(startMs, timeoutSecs, now);
      const showBar = now - startMs >= REVEAL_AFTER_MS;
      if (showBar !== revealed) {
        revealed = showBar;
        meter.dataset.revealed = showBar ? "true" : "false";
        if (showBar) {
          meter.setAttribute("role", "meter");
          meter.setAttribute("aria-label", meterLabel);
          meter.setAttribute("aria-valuemin", "0");
          meter.setAttribute("aria-valuemax", String(Math.round(timeoutSecs)));
        } else {
          meter.setAttribute("role", "status");
          meter.setAttribute("aria-label", statusLabel);
          meter.removeAttribute("aria-valuemin");
          meter.removeAttribute("aria-valuemax");
          meter.removeAttribute("aria-valuenow");
        }
      }
      fill.style.transform = showBar ? `scaleX(${fraction})` : "scaleX(1)";
      if (showBar) {
        const secondsLeft = Math.ceil(fraction * timeoutSecs);
        if (secondsLeft !== shownSeconds) {
          shownSeconds = secondsLeft;
          meter.setAttribute("aria-valuenow", String(secondsLeft));
        }
      }
      return fraction;
    };
    apply(Date.now());
    const tick = () => {
      const fraction = apply(Date.now());
      if (meter.dataset.revealed !== "true" || fraction > 0) {
        raf = requestAnimationFrame(tick);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [meterLabel, startMs, statusLabel, timeoutSecs]);

  return (
    <span
      ref={meterRef}
      data-testid="bash-countdown"
      data-revealed="false"
      role="status"
      aria-label={statusLabel}
      className="group relative inline-flex h-3 w-3 items-center justify-center transition-[width] duration-500 ease-out data-[revealed=true]:w-[72px]"
    >
      <span
        data-testid="bash-countdown-ping"
        className="pointer-events-none absolute left-1/2 top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-emerald-500/40 opacity-75 transition-opacity duration-500 group-data-[revealed=true]:opacity-0 dark:bg-emerald-400/40"
      />
      <span
        data-testid="bash-countdown-track"
        className="relative h-2 w-2 overflow-hidden rounded-full bg-emerald-200 ring-2 ring-emerald-500/20 transition-[width,height] duration-500 ease-out group-data-[revealed=true]:h-[4px] group-data-[revealed=true]:w-[72px] group-data-[revealed=true]:ring-0 dark:bg-emerald-950 dark:ring-emerald-400/20"
      >
        <span
          ref={fillRef}
          data-testid="bash-countdown-fill"
          className="block h-full w-full origin-left will-change-transform"
        >
          <span
            data-testid="bash-countdown-breath"
            className="block h-full w-full animate-pulse bg-emerald-500 dark:bg-emerald-400"
          />
        </span>
      </span>
    </span>
  );
}
