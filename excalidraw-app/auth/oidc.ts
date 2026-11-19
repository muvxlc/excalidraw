import { UserManager, WebStorageStateStore } from "oidc-client-ts";
import { z } from "zod";

const config = z
  .object({
    authority: z.url().pipe(
      z.string().refine((value) => {
        const url = new URL(value);
        return (
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          (url.protocol === "https:" ||
            (import.meta.env.DEV &&
              url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      }),
    ),
    client_id: z.string().trim().min(1),
  })
  .safeParse({
    authority: import.meta.env.VITE_APP_OIDC_ISSUER,
    client_id: import.meta.env.VITE_APP_OIDC_CLIENT_ID,
  });

export const oidcEnabled = config.success;

const claimsSchema = z.object({
  sub: z.string().min(1),
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  email: z.string().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
});

export const toAuthUser = (profile: unknown, freshSignIn: boolean) => {
  const claims = claimsSchema.safeParse(profile);
  if (
    !config.success ||
    !claims.success ||
    (freshSignIn && claims.data.exp <= Date.now() / 1000) ||
    claims.data.iss !== config.data.authority ||
    ![claims.data.aud].flat().includes(config.data.client_id)
  ) {
    return null;
  }
  return {
    uid: claims.data.sub,
    email: claims.data.email ?? null,
    displayName: claims.data.name ?? null,
  };
};

export const createOidcManager = () => {
  if (!config.success) {
    return null;
  }
  const base = new URL(import.meta.env.BASE_URL, window.location.origin);
  return new UserManager({
    ...config.data,
    response_type: "code",
    scope: "openid profile email offline_access",
    redirect_uri: new URL("auth/callback", base).href,
    post_logout_redirect_uri: new URL("auth/signed-out", base).href,
    stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: false,
    accessTokenExpiringNotificationTimeInSeconds: 15,
    requestTimeoutInSeconds: 15,
  });
};
