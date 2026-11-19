import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

it("clears a callback with no pending session and keeps the editor signed out", async () => {
  vi.stubEnv("VITE_APP_OIDC_ISSUER", "https://issuer.example.test");
  vi.stubEnv("VITE_APP_OIDC_CLIENT_ID", "test-client");
  window.history.replaceState(null, "", "/auth/callback?error=access_denied");
  const { authErrorAtom, authReadyAtom, startAuthSession } = await import(
    "../auth"
  );
  const { appJotaiStore } = await import("../app-jotai");
  const seen = vi.fn();

  const stop = startAuthSession(seen);

  try {
    await vi.waitFor(() => expect(appJotaiStore.get(authReadyAtom)).toBe(true));
    expect(appJotaiStore.get(authErrorAtom)).not.toBeNull();
    expect(seen.mock.calls).toEqual([[null]]);
    expect(window.location.pathname + window.location.search).toBe("/");
  } finally {
    stop();
  }
});
