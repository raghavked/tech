/**
 * Who is using this browser: a display name, a user id and a token. In dev mode the person
 * types all three (the token is the server's optional shared token) and they live in
 * localStorage. In oidc mode (auth.ts) the token is the provider's ID token: the name and
 * id stay in localStorage, the token itself only in memory and sessionStorage, so it goes
 * when the browser closes and never outlives its expiry here. In supabase mode
 * (supabase.ts) the token is the project's access token, kept the same way; supabase-js
 * holds the session itself and hands a fresh token over whenever it refreshes one. With
 * built-in accounts (accounts.ts) the token is the server's own session token, which lasts
 * thirty days from its last use and is remembered here until Sign out ends it.
 */
import type { Actor } from "@henosis/protocol";
import { useSyncExternalStore } from "react";

export interface Identity {
  name: string;
  userId: string;
  token: string;
  /** Where the identity came from: the dev form (default), the provider's ID token, or Supabase Auth. */
  provider?: "dev" | "oidc" | "supabase" | "accounts";
  /** oidc, supabase: when the token expires, in ms since the epoch. */
  expiresAt?: number;
}

const KEY = "henosis.identity";
/** oidc: the ID token, per browser tab session. */
const TOKEN_KEY = "henosis.identity.token";
const listeners = new Set<() => void>();
let current: Identity | null = readStored();

function readStored(): Identity | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Identity>;
    if (!v.name || !v.userId) return null;
    if (v.provider === "oidc" || v.provider === "supabase") {
      // The token lives in this tab's session only; without it, or past its expiry, the
      // person signs in again (supabase-js restores its own session and hands a token back).
      const token = sessionStorage.getItem(TOKEN_KEY) ?? "";
      if (!token || (v.expiresAt && v.expiresAt <= Date.now())) return null;
      return {
        name: v.name,
        userId: v.userId,
        token,
        provider: v.provider,
        ...(v.expiresAt ? { expiresAt: v.expiresAt } : {}),
      };
    }
    // A built-in account without its session token is nobody: the sign-in form again.
    if (v.provider === "accounts")
      return v.token
        ? { name: v.name, userId: v.userId, token: v.token, provider: "accounts" }
        : null;
    return { name: v.name, userId: v.userId, token: v.token ?? "" };
  } catch {
    return null;
  }
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * What this browser remembers about the person rather than the machine: where they have been
 * (recents, the last event seen per session), the team they picked, an invitation kept for
 * after signing in, and the notices they put away. It goes when they sign out and when someone
 * else signs in, so the next person on this browser reads none of it.
 */
const PERSONAL_KEYS = ["henosis.recents", "henosis.recents.rooms", "henosis.team", "henosis.join"];
const PERSONAL_PREFIXES = ["henosis.lastseen."];
const PERSONAL_SESSION_PREFIXES = ["henosis.workspace.notice."];

function keysOf(store: Storage, prefixes: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && prefixes.some((p) => k.startsWith(p))) out.push(k);
  }
  return out;
}

function forgetPerson(): void {
  try {
    for (const k of PERSONAL_KEYS) localStorage.removeItem(k);
    for (const k of keysOf(localStorage, PERSONAL_PREFIXES)) localStorage.removeItem(k);
    for (const k of keysOf(sessionStorage, PERSONAL_SESSION_PREFIXES)) sessionStorage.removeItem(k);
  } catch {
    // Private mode or blocked storage: nothing was kept, so nothing is left behind.
  }
}

export function saveIdentity(id: Identity): void {
  // Someone else takes this browser over without signing the last person out first.
  if (current && current.userId !== id.userId) forgetPerson();
  current = id;
  try {
    if (id.provider === "oidc" || id.provider === "supabase") {
      localStorage.setItem(KEY, JSON.stringify({ ...id, token: "" }));
      sessionStorage.setItem(TOKEN_KEY, id.token);
    } else {
      localStorage.setItem(KEY, JSON.stringify(id));
      sessionStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Private mode or blocked storage: identity lives for this page only.
  }
  for (const fn of listeners) fn();
}

export function clearIdentity(): void {
  current = null;
  try {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
  forgetPerson();
  for (const fn of listeners) fn();
}

/** The identity right now, outside React (the desktop shell reads it in shell.ts). */
export function getIdentity(): Identity | null {
  return current;
}

/** The bearer token to send with a request, when there is one (dev: the shared token; oidc, supabase: the person's token). */
export function authHeaders(): Record<string, string> {
  const token = current?.token;
  const userId = current?.userId ?? "";
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    // Who is asking, on every request: the server answers each person what is theirs to read
    // (their groups, their councils). A header carries plain ASCII only, which every id is.
    ...(/^[\x21-\x7e]+$/.test(userId) ? { "x-henosis-user": userId } : {}),
  };
}

/** Called after every save or clear; returns the unsubscribe. */
export function onIdentityChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useIdentity(): Identity | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
    () => null,
  );
}

export function actorOf(id: Identity): Actor {
  return { id: id.userId, kind: "human", name: id.name };
}

/** Two-letter initials for an avatar. */
export function initials(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  const a = parts[0]?.[0] ?? "?";
  const b = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : (parts[0]?.[1] ?? "");
  return (a + b).toUpperCase();
}
