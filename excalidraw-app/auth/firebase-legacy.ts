import {
  connectAuthEmulator,
  getAuth,
  onIdTokenChanged,
  signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";

import { appJotaiStore, atom } from "../app-jotai";
import { getFirebaseApp } from "../data/firebaseApp";

import type { Auth, User } from "firebase/auth";

export type AuthUser = {
  readonly uid: string;
  readonly email: string | null;
  readonly displayName: string | null;
};

export const authUserAtom = atom<AuthUser | null>(null);

const toAuthUser = (user: User | null): AuthUser | null =>
  user
    ? { uid: user.uid, email: user.email, displayName: user.displayName }
    : null;

let auth: Auth | null = null;
let stopListening: (() => void) | null = null;

export const getFirebaseAuth = (): Auth => {
  if (!auth) {
    auth = getAuth(getFirebaseApp());
    const emulatorHost = import.meta.env.VITE_APP_FIREBASE_AUTH_EMULATOR_HOST;
    if (emulatorHost) {
      connectAuthEmulator(auth, `http://${emulatorHost}`, {
        disableWarnings: true,
      });
    }
  }
  return auth;
};

/**
 * Keeps the app store in sync with the signed-in account. `onIdTokenChanged`
 * also fires on token refresh and sign-out, so a revoked or expired session
 * clears the cached identity without a reload.
 */
export const startAuthSession = (setUser?: (user: AuthUser | null) => void) => {
  if (stopListening) {
    return stopListening;
  }
  const applyUser =
    setUser ?? ((user) => appJotaiStore.set(authUserAtom, user));
  stopListening = onIdTokenChanged(getFirebaseAuth(), (user) =>
    applyUser(toAuthUser(user)),
  );
  return stopListening;
};

export const signInWithEmail = async (email: string, password: string) => {
  const credential = await signInWithEmailAndPassword(
    getFirebaseAuth(),
    email,
    password,
  );
  return toAuthUser(credential.user);
};

export const signOutOfAccount = async () => {
  await signOut(getFirebaseAuth());
};
