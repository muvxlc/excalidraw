// @vitest-environment node
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

import { handleRequest } from "../src/app.ts";

const projectId = process.env.GCLOUD_PROJECT ?? "excalidraw-rules-test";
const BOOTSTRAP_TOKEN = "test-bootstrap-token";

const emulatorsRunning = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_AUTH_EMULATOR_HOST,
);

const firebaseApp = initializeApp({ projectId }, "excalidraw-api-test");
const db = getFirestore(firebaseApp);
const deps = {
  db,
  verifyIdToken: async (idToken: string) =>
    getAuth(firebaseApp).verifyIdToken(idToken),
  bootstrapToken: BOOTSTRAP_TOKEN,
};

const authBase = () =>
  `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts`;

const post = async (url: string, body: Record<string, unknown>) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, string>;
};

const seedSignedInAccount = async (email: string) => {
  const created = await post(`${authBase()}:signUp?key=fake`, {
    email,
    password: "secret",
    returnSecureToken: true,
  });
  const signedIn = await post(`${authBase()}:signInWithPassword?key=fake`, {
    email,
    password: "secret",
    returnSecureToken: true,
  });
  return { uid: created.localId, idToken: signedIn.idToken };
};

const clearServerCollections = async () => {
  for (const name of ["admins", "audit"]) {
    const snapshot = await db.collection(name).get();
    await Promise.all(snapshot.docs.map((document) => document.ref.delete()));
  }
};

const describeWithEmulators = emulatorsRunning ? describe : describe.skip;

describeWithEmulators("trusted api", () => {
  beforeEach(async () => {
    await clearServerCollections();
  });

  it("serves health without credentials", async () => {
    const response = await handleRequest(
      { method: "GET", path: "/health" },
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
  });

  it("rejects an unauthenticated identity read and reports the resolved role otherwise", async () => {
    const anonymous = await handleRequest({ method: "GET", path: "/me" }, deps);
    expect(anonymous.status).toBe(401);

    const account = await seedSignedInAccount("api-user@example.test");
    const authenticated = await handleRequest(
      {
        method: "GET",
        path: "/me",
        authorization: `Bearer ${account.idToken}`,
      },
      deps,
    );
    expect(authenticated.status).toBe(200);
    expect(authenticated.body).toEqual({ uid: account.uid, isAdmin: false });
  });

  it("bootstraps exactly one admin with an audit record and refuses every later attempt", async () => {
    const first = await seedSignedInAccount("operator@example.test");
    const second = await seedSignedInAccount("intruder@example.test");

    const withoutToken = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: `Bearer ${first.idToken}`,
      },
      deps,
    );
    expect(withoutToken.status).toBe(403);

    const bootstrapped = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: `Bearer ${first.idToken}`,
        bootstrapToken: BOOTSTRAP_TOKEN,
      },
      deps,
    );
    expect(bootstrapped.status).toBe(201);
    expect((await db.collection("admins").doc(first.uid).get()).exists).toBe(
      true,
    );
    expect((await db.collection("audit").get()).docs[0].data()).toMatchObject({
      actor: first.uid,
      action: "bootstrap-admin",
      target: first.uid,
    });

    const repeated = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: `Bearer ${second.idToken}`,
        bootstrapToken: BOOTSTRAP_TOKEN,
      },
      deps,
    );
    expect(repeated.status).toBe(403);
    expect(repeated.body.code).toBe("already-bootstrapped");
    expect((await db.collection("admins").doc(second.uid).get()).exists).toBe(
      false,
    );
  });

  it("treats an invalid token as unauthenticated", async () => {
    const response = await handleRequest(
      {
        method: "GET",
        path: "/me",
        authorization: "Bearer not-a-real-token",
      },
      deps,
    );
    expect(response.status).toBe(401);
  });
});
