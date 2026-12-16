import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { bashCountdownFraction } from "./bash-countdown";

/**
 * Countdown track for an in-flight bash call. The fill scales toward empty on
 * each frame. Width is not used: a 72px bar only moves a fraction of a pixel
 * per frame, and setting width snaps to a whole pixel. Transform stays off
 * React's style prop so a streaming re-render cannot put the bar back.
 */
export function BashCountdownMeter({
  timeoutSecs,
  startMs,
}: {
  timeoutSecs: number;
  startMs: number;
}) {
  const { t } = useTranslation();
  const meterRef = useRef<HTMLSpanElement>(null);
  const fillRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const meter = meterRef.current;
    const fill = fillRef.current;
    if (!meter || !fill) return;
    let raf = 0;
    let shownSeconds = -1;
    const apply = (now: number) => {
      const fraction = bashCountdownFraction(startMs, timeoutSecs, now);
      fill.style.transform = `scaleX(${fraction})`;
      const secondsLeft = Math.ceil(fraction * timeoutSecs);
      if (secondsLeft !== shownSeconds) {
        shownSeconds = secondsLeft;
        meter.setAttribute("aria-valuenow", String(secondsLeft));
      }
      return fraction;
    };
    apply(Date.now());
    const tick = () => {
      if (apply(Date.now()) > 0) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [startMs, timeoutSecs]);

  return (
    <span
      ref={meterRef}
      data-testid="bash-countdown"
      role="meter"
      aria-label={t("chat.toolCall.command.timeoutMeter", "Command timeout")}
      aria-valuemin={0}
      aria-valuemax={Math.round(timeoutSecs)}
      aria-valuenow={Math.ceil(bashCountdownFraction(startMs, timeoutSecs, Date.now()) * timeoutSecs)}
      className="inline-block h-[3px] w-[72px] overflow-hidden rounded-full bg-border"
    >
      <span
        ref={fillRef}
        data-testid="bash-countdown-fill"
        className="block h-full w-full origin-left rounded-full bg-ink-2 will-change-transform"
      />
    </span>
  );
}
