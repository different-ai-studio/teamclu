import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useSessionStore } from "@/stores/session-store";
import { ComposerStack } from "../ComposerStack";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, options?: Record<string, unknown>) => {
      const template = fallback ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
        String(options?.[token] ?? `{{${token}}}`),
      );
    },
  }),
}));

vi.mock("@/hooks/use-actor-display-name", () => ({
  useActorDisplayName: (actorId: string) => `Agent-${actorId}`,
}));

describe("ComposerStack agent dock", () => {
  beforeEach(() => {
    useSessionStore.setState({
      activeSessionId: "sess-1",
      sessions: [{ id: "sess-1", messages: [] }],
    });
  });

  it("shows the agent shell with a working interrupt control", () => {
    const onInterrupt = vi.fn();
    render(
      <ComposerStack
        agents={[{ actorId: "agent-1", displayName: "MACMINI" }]}
        onInterrupt={onInterrupt}
      />,
    );

    expect(screen.getByTestId("streaming-agents-dock")).toBeTruthy();
    expect(screen.getByTestId("streaming-agent-shell")).toBeTruthy();
    expect(screen.getByTestId("streaming-agent-row")).toBeTruthy();
    fireEvent.click(screen.getByTestId("streaming-agent-stop"));
    expect(onInterrupt).toHaveBeenCalledWith("agent-1");
  });

  it("renders no dock when no agent is streaming", () => {
    render(
      <ComposerStack agents={[]} onInterrupt={vi.fn()}>
        <div data-testid="child-input">input</div>
      </ComposerStack>,
    );

    expect(screen.queryByTestId("streaming-agents-dock")).toBeNull();
    expect(screen.getByTestId("child-input")).toBeTruthy();
  });
});
