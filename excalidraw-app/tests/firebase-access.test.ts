// @vitest-environment node
import fs from "fs";
import path from "path";

import { getBytes, ref, uploadBytes } from "firebase/storage";
import { doc, getDoc, getDocs, setDoc, collection } from "firebase/firestore";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";

import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import type { Firestore } from "firebase/firestore";
import type { FirebaseStorage } from "firebase/storage";

/**
 * Access-rule proof for account documents and the legacy anonymous rooms.
 *
 * Runs only against the Firebase emulators; the default suite skips it.
 * Acceptance invocation:
 *   firebase emulators:exec --only auth,firestore,storage \
 *     "yarn vitest run excalidraw-app/tests/firebase-access.test.ts"
 */
const projectId = process.env.GCLOUD_PROJECT ?? "excalidraw-rules-test";

const emulatorsRunning = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_STORAGE_EMULATOR_HOST,
);

const rulesDir = path.resolve(__dirname, "../../firebase-project");
const readRules = (file: string) =>
  fs.readFileSync(path.join(rulesDir, file), "utf8");

const documentBody = (ownerUid: string) => ({
  ownerUid,
  title: "owned",
  revision: 0,
  updatedAt: 1_700_000_000_000,
  assetRefs: [],
});

const describeWithEmulators = emulatorsRunning ? describe : describe.skip;

describeWithEmulators("account and room access rules", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId,
      firestore: { rules: readRules("firestore.rules") },
      storage: { rules: readRules("storage.rules") },
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.clearStorage();
  });

  const db = (uid: string): Firestore =>
    testEnv.authenticatedContext(uid).firestore() as unknown as Firestore;
  const anonDb = (): Firestore =>
    testEnv.unauthenticatedContext().firestore() as unknown as Firestore;
  const storage = (uid: string): FirebaseStorage =>
    testEnv.authenticatedContext(uid).storage() as unknown as FirebaseStorage;
  const anonStorage = (): FirebaseStorage =>
    testEnv.unauthenticatedContext().storage() as unknown as FirebaseStorage;

  it("keeps legacy anonymous rooms writable and readable by id, but not listable", async () => {
    const anon = anonDb();
    await assertSucceeds(
      setDoc(doc(anon, "scenes/room-1"), { ciphertext: "x", iv: "y" }),
    );
    await assertSucceeds(getDoc(doc(anon, "scenes/room-1")));
    await assertFails(getDocs(collection(anon, "scenes")));
  });

  it("lets an owner write their own document but not claim a foreign ownerUid", async () => {
    const userA = db("userA");
    await assertSucceeds(
      setDoc(doc(userA, "users/userA/documents/doc-1"), documentBody("userA")),
    );
    await assertSucceeds(getDoc(doc(userA, "users/userA/documents/doc-1")));
    await assertFails(
      setDoc(doc(userA, "users/userA/documents/doc-2"), documentBody("userB")),
    );
  });

  it("denies cross-uid and anonymous account document access", async () => {
    await assertSucceeds(
      setDoc(
        doc(db("userA"), "users/userA/documents/doc-1"),
        documentBody("userA"),
      ),
    );
    await assertFails(getDoc(doc(db("userB"), "users/userA/documents/doc-1")));
    await assertFails(
      setDoc(
        doc(db("userB"), "users/userA/documents/doc-1"),
        documentBody("userA"),
      ),
    );
    await assertFails(getDoc(doc(anonDb(), "users/userA/documents/doc-1")));
    await assertFails(getDoc(doc(anonDb(), "users/userA")));
  });

  it("keeps audit records and admin roles server-only", async () => {
    const userA = db("userA");
    await assertFails(
      setDoc(doc(userA, "audit/entry-1"), { action: "self-promote" }),
    );
    await assertFails(getDoc(doc(userA, "audit/entry-1")));
    await assertFails(setDoc(doc(userA, "admins/userA"), { role: "admin" }));
  });

  it("denies collections outside the documented paths", async () => {
    await assertFails(getDoc(doc(db("userA"), "mystery/thing")));
    await assertFails(setDoc(doc(anonDb(), "mystery/thing"), { a: 1 }));
  });

  it("keeps anonymous room files open and account assets owner-only", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    await assertSucceeds(
      uploadBytes(ref(anonStorage(), "files/rooms/room-1/a.png"), bytes),
    );
    await assertSucceeds(
      uploadBytes(ref(anonStorage(), "files/shareLinks/link-1/a.png"), bytes),
    );
    await assertSucceeds(
      uploadBytes(
        ref(storage("userA"), "users/userA/documents/doc-1/assets/a.png"),
        bytes,
      ),
    );
    await assertSucceeds(
      getBytes(
        ref(storage("userA"), "users/userA/documents/doc-1/assets/a.png"),
      ),
    );
    await assertFails(
      uploadBytes(
        ref(storage("userB"), "users/userA/documents/doc-1/assets/b.png"),
        bytes,
      ),
    );
    await assertFails(
      uploadBytes(
        ref(anonStorage(), "users/userA/documents/doc-1/assets/c.png"),
        bytes,
      ),
    );
  });
});
