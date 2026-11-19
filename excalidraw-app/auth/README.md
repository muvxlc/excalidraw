# Browser account sign-in

Set `VITE_APP_OIDC_ISSUER` to the exact discovery issuer (including any trailing slash) and `VITE_APP_OIDC_CLIENT_ID` to the public SPA client ID at build time. Do not use a client secret. Without both settings, the editor remains usable without account sign-in.

Register `auth/callback` and `auth/signed-out` under the app's deployed base URL as the sign-in and post-logout redirect URLs. Serve the SPA on both paths. Use HTTPS, allow the app origin on discovery and token endpoints, and enable code with S256 PKCE, refresh grants for `offline_access`, and RP-initiated logout. Vite development allows HTTP issuer URLs on loopback only.

The session survives reload in the current tab. Closing the tab clears its local session only. **Sign out** also requests provider logout.
