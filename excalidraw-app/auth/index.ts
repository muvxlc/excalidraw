import { appJotaiStore, atom } from "../app-jotai";

import { createOidcManager, toAuthUser } from "./oidc";

import type { User } from "oidc-client-ts";

export { oidcEnabled } from "./oidc";

export type AuthUser = {
  readonly uid: string;
  readonly email: string | null;
  readonly displayName: string | null;
};

export const authUserAtom = atom<AuthUser | null>(null);
export const authReadyAtom = atom(false);
export const authErrorAtom = atom<string | null>(null);

let manager: ReturnType<typeof createOidcManager> = null;
let stopListening: (() => void) | null = null;
let renewal: Promise<void> | null = null;
let renewSession: (() => Promise<void> | undefined) | null = null;
let signingOut = false;
let signOutSequence = 0;

const reportAuthError = (message: string, error: unknown) => {
  if (!(error instanceof Error)) {
    throw error;
  }
  // Provider errors can contain callback URLs or tokens. Report only app copy.
  console.warn(message);
  appJotaiStore.set(authErrorAtom, message);
};

export const startAuthSession = (setUser?: (user: AuthUser | null) => void) => {
  if (stopListening) {
    return stopListening;
  }
  const applyUser =
    setUser ?? ((user) => appJotaiStore.set(authUserAtom, user));
  let client: ReturnType<typeof createOidcManager>;
  try {
    client = createOidcManager();
  } catch (error) {
    reportAuthError("Account sign-in needs browser session storage.", error);
    applyUser(null);
    return () => {};
  }
  if (!client) {
    applyUser(null);
    return () => {};
  }
  manager = client;
  let listening = true;
  const callbackUrl = new URL(window.location.href);
  const signInCallback =
    callbackUrl.pathname === new URL(client.settings.redirect_uri).pathname;
  const signOutCallback =
    callbackUrl.pathname ===
    new URL(client.settings.post_logout_redirect_uri ?? "", callbackUrl)
      .pathname;
  let freshSignIn = signInCallback;
  appJotaiStore.set(authReadyAtom, false);

  const clearUser = () => {
    if (listening) {
      applyUser(null);
    }
  };
  const publishUser = async (user: User) => {
    // OIDC refresh may keep the original ID token. The access token owns session expiry.
    const identity = user.id_token && toAuthUser(user.profile, freshSignIn);
    if (identity && !user.expired) {
      if (listening && !signingOut) {
        applyUser(identity);
      }
    } else {
      await client.removeUser();
    }
  };
  const renew = () => {
    if (!listening || signingOut) {
      return;
    }
    renewal ??= (async () => {
      const user = await client.getUser();
      if (user?.refresh_token) {
        await client.signinSilent();
      } else if (user?.expired) {
        await client.removeUser();
      }
    })()
      .catch(async (error: unknown) => {
        await client.removeUser();
        reportAuthError("Session expired. Sign in again.", error);
      })
      .finally(() => {
        renewal = null;
      });
    return renewal;
  };

  const unsubscribe = [
    client.events.addUserLoaded(publishUser),
    client.events.addUserUnloaded(clearUser),
    client.events.addAccessTokenExpiring(renew),
    client.events.addAccessTokenExpired(renew),
  ];
  renewSession = renew;
  stopListening = () => {
    listening = false;
    unsubscribe.forEach((stop) => stop());
    stopListening = null;
    renewSession = null;
  };

  void (async () => {
    if (signInCallback || signOutCallback) {
      window.history.replaceState(
        null,
        "",
        new URL(import.meta.env.BASE_URL, window.location.origin),
      );
    }
    try {
      if (signInCallback) {
        await client.signinRedirectCallback(callbackUrl.href);
      } else if (signOutCallback) {
        await client.signoutRedirectCallback(callbackUrl.href);
      } else {
        const user = await client.getUser();
        if (user?.expired && user.refresh_token) {
          await renew();
        } else if (user) {
          await publishUser(user);
        }
      }
    } catch (error) {
      await client.removeUser();
      reportAuthError(
        "Account session could not be loaded. Sign in again.",
        error,
      );
    } finally {
      freshSignIn = false;
      if (listening) {
        appJotaiStore.set(authReadyAtom, true);
      }
    }
  })();

  return stopListening;
};

const readToken = async (kind: "access" | "id", ownerUid?: string) => {
  const client = manager;
  const renew = renewSession;
  const sequence = signOutSequence;
  if (!client || !renew || signingOut) {
    return null;
  }
  const current = () =>
    client === manager &&
    renew === renewSession &&
    sequence === signOutSequence;
  const idExpired = (user: User) => user.profile.exp <= Date.now() / 1000;
  try {
    let user = await client.getUser();
    if (!current() || !user || (ownerUid && user.profile.sub !== ownerUid)) {
      return null;
    }
    if (
      user.refresh_token &&
      (user.expired || (kind === "id" && idExpired(user)))
    ) {
      await renew();
      user = await client.getUser();
    }
    if (
      !current() ||
      !user ||
      user.expired ||
      (ownerUid && user.profile.sub !== ownerUid)
    ) {
      return null;
    }
    return (
      (kind === "access"
        ? user.access_token
        : !idExpired(user) && user.id_token) || null
    );
  } catch (error) {
    reportAuthError(
      "Account session could not be loaded. Sign in again.",
      error,
    );
    return null;
  }
};

export const getAuthAccessToken = async (): Promise<string | null> =>
  readToken("access");

/** The persistence API verifies the OIDC ID token, not the OAuth access token. */
export const getAuthIdToken = async (
  ownerUid: string,
): Promise<string | null> => readToken("id", ownerUid);

export const signInToAccount = async () => {
  appJotaiStore.set(authErrorAtom, null);
  try {
    await manager?.signinRedirect({ nonce: window.crypto.randomUUID() });
  } catch (error) {
    reportAuthError("Could not sign in. Try again.", error);
  }
};

export const signOutOfAccount = async () => {
  if (!manager || signingOut) {
    return;
  }
  signingOut = true;
  signOutSequence++;
  appJotaiStore.set(authErrorAtom, null);
  try {
    await renewal;
    await manager.signoutRedirect({ state: "signed-out" });
  } catch (error) {
    await manager.removeUser();
    reportAuthError(
      "Signed out here, but the provider could not be reached.",
      error,
    );
  } finally {
    signingOut = false;
  }
};
