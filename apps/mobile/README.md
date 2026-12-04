# Henosis mobile

A Capacitor shell around the web client in `apps/web`, with native push. The shell loads
`../web/dist`, so the product is the same client as the web app and the desktop shell.

This directory is excluded from the pnpm workspace (`"henosis:excluded": true` here and
`!apps/mobile` in `pnpm-workspace.yaml`) so the monorepo install never pulls the native
toolchains. Install its dependencies here, with npm, when you build the app.

## Build

```bash
pnpm --filter @henosis/web build      # the client the shell wraps
cd apps/mobile
npm install
npx cap add ios                      # or: npx cap add android
npx cap sync
npx cap open ios                     # Xcode; or: npx cap open android
```

Repeat `pnpm --filter @henosis/web build && npx cap sync` after every client change.

For development on a device, uncomment `server.url` in `capacitor.config.ts` and point it at
the Vite dev server (`pnpm --filter @henosis/web dev`), which proxies `/ws` and `/api` to the
Henosis server.

## Push

`src/push.ts` registers with APNs/FCM and posts the token to `POST /api/push/subscribe`
(`{ userId, platform, token }`, signed with the person's sign-in token where the server signs
people in), the route a browser subscribes through. The server keeps the device on the
person's list and does not deliver to APNs/FCM yet (`docs/30_notifications.md`, "What is not
done"); the per-user inbox is also readable at `GET /api/notifications?user=<id>`. A tapped notification carries a deep link
`henosis://p/<project>/s/<session>` that the shell turns into the client's hash route.

## Widgets

The native widget targets are not in this repository yet. They draw from two calls on the
Henosis server: `GET /api/glance?user=<id>` (the one needs-you number, the top gate with its
quorum, agents running, tokens today, in one answer for a WidgetKit timeline) and
`POST /api/glance/vote?user=<id>` for the Approve App Intent, which sends the same vote the
session takes (`DEFAULT_RATING`, 4, for a plain approve under a release gate) without opening
the app. The web client's `#/glance` route renders the same three widgets and is the reference
for their copy and states (`apps/web/src/views/Glance.tsx`, `apps/web/src/glance.ts`).


Add `henosis` as a URL scheme in the iOS target (Info → URL Types) and an intent filter in
`AndroidManifest.xml` so links open the app.
