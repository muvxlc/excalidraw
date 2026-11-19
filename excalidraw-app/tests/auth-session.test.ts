// @vitest-environment node
import { onIdTokenChanged } from "firebase/auth";

import type { AuthUser } from "../auth/firebase-legacy";

const authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;

const seedUser = async (email: string, password: string) => {
  const response = await fetch(
    `http://${authEmulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  if (!response.ok) {
    throw new Error(`seeding ${email} failed: ${response.status}`);
  }
  return (await response.json()) as { localId: string };
};

const describeWithEmulators = authEmulatorHost ? describe : describe.skip;

describeWithEmulators("account auth session", () => {
  let authModule: typeof import("../auth/firebase-legacy");

  beforeAll(async () => {
    Object.assign(import.meta.env, {
      VITE_APP_FIREBASE_CONFIG: JSON.stringify({
        apiKey: "fake-key",
        projectId: process.env.GCLOUD_PROJECT ?? "excalidraw-rules-test",
      }),
      VITE_APP_FIREBASE_AUTH_EMULATOR_HOST: authEmulatorHost,
    });
    authModule = await import("../auth/firebase-legacy");
  });

  it("signs in a seeded account and clears the identity on sign-out", async () => {
    const user = await seedUser("owner-a@example.test", "secret-a");
    const seen: Array<AuthUser | null> = [];
    authModule.startAuthSession((next) => seen.push(next));

    const signedIn = await authModule.signInWithEmail(
      "owner-a@example.test",
      "secret-a",
    );
    expect(signedIn?.uid).toBe(user.localId);
    expect(seen.at(-1)?.uid).toBe(user.localId);

    await authModule.signOutOfAccount();
    expect(seen.at(-1)).toBeNull();
  });

  it("rejects a wrong password without leaking a session", async () => {
    await seedUser("owner-b@example.test", "secret-b");
    const error = await authModule
      .signInWithEmail("owner-b@example.test", "wrong")
      .then(
        () => null,
        (rejection) => rejection as { code?: string },
      );
    // the auth emulator still answers with the legacy wrong-password code
    expect(error?.code).toMatch(
      /^auth\/(invalid-credential|wrong-password|invalid-login-credentials)$/,
    );
    expect(authModule.getFirebaseAuth().currentUser).toBeNull();
  });

  it("replays the existing session to a new listener, which is what a reload sees", async () => {
    const user = await seedUser("owner-c@example.test", "secret-c");
    await authModule.signInWithEmail("owner-c@example.test", "secret-c");

    const replayed = await new Promise<AuthUser | null>((resolve, reject) => {
      const stop = onIdTokenChanged(
        authModule.getFirebaseAuth(),
        (next) => {
          stop();
          resolve(
            next
              ? { uid: next.uid, email: next.email, displayName: null }
              : null,
          );
        },
        reject,
      );
    });

    expect(replayed?.uid).toBe(user.localId);
    await authModule.signOutOfAccount();
  });
});
