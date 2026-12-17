/**
 * The chat message Ask your apps' Fix stages in an app's chat: it turns on the
 * setting a published app needs to accept Fabricator's sign-in. For Copilot,
 * so it stays in English; the user reads its translated summary instead.
 */
export const ASK_FIX_PROMPT =
  'In rayfin/rayfin.yml, set `externalEntraExchange: true` under `services.auth.fabric` (adding the keys that are ' +
  "missing, and keeping everything else as it is), so Fabricator's Ask your apps can sign in to the published app " +
  "as me with my Fabric account and read its data. Don't change anything else in the app."
