import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

it("clears a callback with no pending session and keeps the editor signed out", async () => {
  vi.resetModules();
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

it.each([
  { issuer: undefined, clientId: undefined },
  { issuer: "", clientId: "" },
  { issuer: "not a URL", clientId: "test-client" },
  { issuer: "http://issuer.example.test", clientId: "test-client" },
  { issuer: "https://issuer.example.test/?q=1", clientId: "test-client" },
])(
  "keeps account auth disabled with unusable issuer $issuer",
  async ({ issuer, clientId }) => {
    vi.resetModules();
    vi.stubEnv("VITE_APP_OIDC_ISSUER", issuer);
    vi.stubEnv("VITE_APP_OIDC_CLIENT_ID", clientId);

    const { oidcEnabled, startAuthSession } = await import("../auth");
    const setUser = vi.fn();
    const stop = startAuthSession(setUser);

    try {
      expect(oidcEnabled).toBe(false);
      expect(setUser).toHaveBeenLastCalledWith(null);
    } finally {
      stop();
    }
  },
);
