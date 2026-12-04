import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { watchAccount } from "./accounts.js";
import { hoistCallback, loadAuthInfo, watchExpiry } from "./auth.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { onIdentityChange } from "./identity.js";
import { connectLinks } from "./links.js";
import { connectPush } from "./push.js";
import { connectShell } from "./shell.js";
import { supabaseClient } from "./supabase.js";
// The faces, served with the app: one variable sans (upright, and italic for emphasis inside a
// document) and a mono for code. tokens.css names them.
import "@fontsource-variable/hanken-grotesk/wght.css";
import "@fontsource-variable/hanken-grotesk/wght-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles/accounts.css";
import "./styles/approval-dial.css";
import "./styles/baton-handoff.css";
import "./styles/connectors.css";
import "./styles/council-table.css";
import "./styles/desk.css";
import "./styles/governance.css";
import "./styles/network.css";
import "./styles/org.css";
import "./styles/providers.css";
import "./styles/push.css";
import "./styles/scale.css";
import "./styles/skills.css";
import "./styles/benchmarks.css";
import "./styles/spend-ring.css";
import "./styles/surfaces-night.css";
import "./styles/work.css";
import "./styles/lists.css";
import "./styles/directory.css";
import "./styles/gaps.css";
import "./styles/loose.css";

// PWA shell: the service worker caches the shell and passes /ws and /api through. Its URL
// and scope follow the app's base (`/` here, `/app/` on the hosted deployment).
try {
  if ("serviceWorker" in navigator) {
    addEventListener("load", () => {
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
    });
  }
} catch {
  // ignore
}

// Identity (auth.ts): the provider's ?code=&state= on this page becomes #/auth/callback, and
// an ID token is refreshed, or the person signed out, shortly before it expires.
hoistCallback();
watchExpiry(onIdentityChange);
// Supabase Auth (supabase.ts): restore the session supabase-js kept, or read the one a magic
// link brought back in the URL, as soon as the server says that is how people sign in.
loadAuthInfo().then((info) => {
  if (info.mode === "supabase") supabaseClient(info).catch(() => undefined);
  // Built-in accounts (accounts.ts): a session that ended elsewhere ends here too.
  if (info.mode === "accounts") watchAccount();
});
// Deep links: ?link=henosis://… on load, then "henosis:link" DOM events (the desktop shell dispatches them).
connectLinks();
// A click on a push notice lands on its page; nothing is asked of the browser here (push.ts).
connectPush();
// Desktop shell (Tauri): learn where the server is, then tray clicks and henosis:// deep links
// arrive as window events. Resolves at once in a browser.
connectShell().then(() => {
  const el = document.getElementById("root");
  // Last resort: when the shell itself cannot render, a bare recovery row instead of a white page.
  if (el)
    createRoot(el).render(
      <ErrorBoundary>
        <App />
      </ErrorBoundary>,
    );
});
