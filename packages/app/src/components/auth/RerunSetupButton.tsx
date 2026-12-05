import { RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useOnboardingStore } from "@/stores/onboarding";

/**
 * Re-run first-run setup from the language step.
 *
 * Reload rather than flipping state in place: the wizard's later inputs were
 * seeded on the way here, and a reload re-derives all of it, which is what
 * makes the re-run identical to a first run. The WebView2 page sits after
 * language, so this is also how a wrong language choice is corrected.
 */
export function rerunSetup() {
  useOnboardingStore.getState().reset();
  window.location.reload();
}

export function RerunSetupButton() {
  const { t } = useTranslation();
  return (
    // Sits inside the drag strip, opposite the traffic lights. Painted after
    // the drag region, so it stays clickable.
    <button
      type="button"
      onClick={rerunSetup}
      className="absolute right-6 top-6 inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-[12px] text-faint transition-colors hover:bg-panel hover:text-foreground"
    >
      <RotateCcw className="h-3.5 w-3.5" />
      {t("auth.onboarding.rerunSetup", "Run setup again")}
    </button>
  );
}
