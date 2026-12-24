import { create } from "zustand";
import type { ParsedLoginLink } from "@/lib/auth/login-link";

// SEC-3: OS-delivered login links (`teamclu://login?code=...`) are held in
// memory until the user confirms the target organization and account.

interface LoginLinkConfirmationState {
  requested: ParsedLoginLink | null;
  request: (link: ParsedLoginLink) => void;
  dismiss: () => void;
}

export const useLoginLinkConfirmation = create<LoginLinkConfirmationState>((set) => ({
  requested: null,
  request: (link) => set({ requested: link }),
  dismiss: () => set({ requested: null }),
}));

export function requestLoginLinkConfirmation(link: ParsedLoginLink): void {
  useLoginLinkConfirmation.getState().request(link);
}

export function resetLoginLinkConfirmationForTests(): void {
  useLoginLinkConfirmation.setState({ requested: null });
}
