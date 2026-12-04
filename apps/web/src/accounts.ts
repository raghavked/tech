/**
 * Built-in accounts in the browser (docs/20_hosting.md, "Built-in accounts"). `GET /api/auth`
 * says `accounts`; the sign-in card (views/AccountSignIn.tsx) sends an email and a password
 * to the server and the session token it answers becomes the identity (provider `accounts`),
 * sent on every fetch and socket as the other modes' tokens are. The session lasts thirty
 * days from its last use, so the token is remembered across visits; Sign out ends it on the
 * server too, not only here.
 *
 * The password is never kept: it leaves this module in the one request that needs it.
 */
import { useSyncExternalStore } from "react";
import type { AuthInfo } from "./auth.js";
import { copy } from "./copy.js";
import { clearIdentity, getIdentity, onIdentityChange, saveIdentity } from "./identity.js";
import { endPushOnSignOut } from "./push.js";
import { apiUrl } from "./shell.js";

export interface Account {
  id: string;
  name: string;
  email: string;
  emailProven: boolean;
  codePending: boolean;
  sessions: number;
}

export type AccountField = "name" | "email" | "password" | "current" | "code";

/** A refusal from an account route: the server's sentence, and the field it is about. */
export class AccountRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly field: AccountField | null,
  ) {
    super(message);
    this.name = "AccountRefusal";
  }
}

async function call<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  token?: string,
): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method,
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).catch(() => {
    throw new AccountRefusal(copy.workspace.unreachable, 0, null);
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; field?: AccountField };
  if (!res.ok)
    throw new AccountRefusal(
      data.error ?? `${res.status} ${res.statusText}`,
      res.status,
      data.field ?? null,
    );
  return data;
}

const tokenNow = (): string => {
  const id = getIdentity();
  return id?.provider === "accounts" ? id.token : "";
};

// ---- the signed-in person's account, shared by Home and Settings -------------------------

interface AccountState {
  account: Account | null;
  /** Whether this server mails codes (so an unproven email can be proven). */
  mail: boolean;
}
let state: AccountState = { account: null, mail: false };
const listeners = new Set<() => void>();

function setState(next: AccountState): void {
  state = next;
  for (const fn of listeners) fn();
}

/** What the server says of the account behind this browser's session; null until it has. */
export function useAccount(): AccountState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
    () => state,
  );
}

function signedIn(res: { token: string; account: Account }, mail: boolean): void {
  saveIdentity({
    name: res.account.name,
    userId: res.account.id,
    token: res.token,
    provider: "accounts",
  });
  setState({ account: res.account, mail });
}

export async function signUp(
  auth: AuthInfo,
  input: { name: string; email: string; password: string; invite?: string | null },
): Promise<void> {
  const res = await call<{ token: string; account: Account }>("POST", "/api/account/signup", {
    name: input.name,
    email: input.email,
    password: input.password,
    ...(input.invite ? { invite: input.invite } : {}),
  });
  signedIn(res, auth.mail === true);
}

export async function signIn(auth: AuthInfo, email: string, password: string): Promise<void> {
  const res = await call<{ token: string; account: Account }>("POST", "/api/account/signin", {
    email,
    password,
  });
  signedIn(res, auth.mail === true);
}

/** Ask for a reset code by mail; the answer is the same whether or not the email has an account. */
export function requestReset(email: string): Promise<unknown> {
  return call("POST", "/api/account/reset/request", { email });
}

/** Set a new password with a mailed code, or with the token of a link an operator made. */
export function resetPassword(
  input: { email: string; code: string; password: string } | { token: string; password: string },
): Promise<unknown> {
  return call("POST", "/api/account/reset", input);
}

/**
 * Read the account again. A session the server no longer knows (it ended, or was signed out
 * somewhere else) signs this browser out; a server that did not answer changes nothing.
 */
export async function refreshAccount(): Promise<void> {
  const token = tokenNow();
  if (!token) return;
  try {
    const res = await call<{ account: Account; mail: boolean }>(
      "GET",
      "/api/account",
      undefined,
      token,
    );
    if (tokenNow() !== token) return;
    setState({ account: res.account, mail: res.mail });
    const id = getIdentity();
    if (id && id.name !== res.account.name) saveIdentity({ ...id, name: res.account.name });
  } catch (err) {
    if (err instanceof AccountRefusal && err.status === 401 && tokenNow() === token)
      clearIdentity();
  }
}

export async function rename(name: string): Promise<void> {
  const res = await call<{ account: Account; mail: boolean }>(
    "PUT",
    "/api/account",
    { name },
    tokenNow(),
  );
  setState({ account: res.account, mail: res.mail });
  const id = getIdentity();
  if (id) saveIdentity({ ...id, name: res.account.name });
}

/** Change the password; every other session of the account ends. Answers how many did. */
export async function changePassword(current: string, next: string): Promise<number> {
  const res = await call<{ ended: number }>(
    "POST",
    "/api/account/password",
    { current, next },
    tokenNow(),
  );
  void refreshAccount();
  return res.ended;
}

export async function confirmEmail(code: string): Promise<void> {
  const res = await call<{ account: Account; mail: boolean }>(
    "POST",
    "/api/account/verify",
    { code },
    tokenNow(),
  );
  setState({ account: res.account, mail: res.mail });
}

export function resendCode(): Promise<unknown> {
  return call("POST", "/api/account/verify/resend", undefined, tokenNow());
}

/** End this session on the server and forget it here; the identity goes either way. */
export function signOutAccount(): void {
  const token = tokenNow();
  // This device's notices end with the session: the sign-out route takes the device off the list.
  const deviceId = endPushOnSignOut({ tellServer: false });
  clearIdentity();
  setState({ account: null, mail: state.mail });
  if (token)
    call("POST", "/api/account/signout", deviceId ? { deviceId } : undefined, token).catch(
      () => undefined,
    );
}

/** End every session of the account, this one included. */
export async function signOutEverywhere(): Promise<void> {
  await call("POST", "/api/account/signout-all", undefined, tokenNow());
  // The server took every device of the account off its list; this browser ends its own half.
  endPushOnSignOut({ tellServer: false });
  clearIdentity();
  setState({ account: null, mail: state.mail });
}

/**
 * Called once at startup under a server with built-in accounts: read the account when someone
 * signs in and whenever the tab is looked at again, so a session ended elsewhere ends here.
 */
export function watchAccount(): void {
  let last = "";
  const check = () => {
    const token = tokenNow();
    if (token && token !== last) void refreshAccount();
    last = token;
  };
  onIdentityChange(check);
  check();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refreshAccount();
  });
}

/** The token of a reset link (`#/reset/<token>`) in an address, or null. */
export function resetTokenOf(hash: string): string | null {
  const m = hash.match(/^#\/reset\/([\w-]{20,128})$/);
  return m ? (m[1] as string) : null;
}
