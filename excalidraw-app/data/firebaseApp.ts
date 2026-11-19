import { initializeApp } from "firebase/app";

let firebaseConfig: Record<string, any>;
try {
  firebaseConfig = JSON.parse(import.meta.env.VITE_APP_FIREBASE_CONFIG);
} catch (error: any) {
  console.warn(
    `Error JSON parsing firebase config. Supplied value: ${
      import.meta.env.VITE_APP_FIREBASE_CONFIG
    }`,
  );
  firebaseConfig = {};
}

export const getFirebaseConfig = () => firebaseConfig;

let firebaseApp: ReturnType<typeof initializeApp> | null = null;

export const getFirebaseApp = () => {
  if (!firebaseApp) {
    firebaseApp = initializeApp(firebaseConfig);
  }
  return firebaseApp;
};
