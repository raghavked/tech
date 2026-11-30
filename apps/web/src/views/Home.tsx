import { useId, useRef, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import type { Me } from "../api.js";
import { copy } from "../copy.js";
import { type Identity, saveIdentity, slugify } from "../identity.js";
import { Mark } from "../ui.js";
import { AccountSignIn } from "./AccountSignIn.js";
import { AskDesk } from "./Desk.js";
import { FirstRun } from "./FirstRun.js";
import { SignInPending, SsoSignIn, useAuthInfo } from "./SignIn.js";
import { SupabaseSignIn } from "./SupabaseSignIn.js";

export function Home({
  me,
  meError,
  identity,
  ctx,
  onRetry,
}: {
  me: Me | null;
  meError: string | null;
  identity: Identity | null;
  ctx: ShellContext;
  /** Reload /api/me; the offline state's one action. */
  onRetry?: () => void;
}) {
  const needsIdentity = ctx.route.name !== "home" && !identity;
  return (
    <Shell ctx={ctx} title={identity ? copy.home.title : copy.product}>
      <div className="column page home">
        {!identity && (
          <div className="hero hero-card">
            <Mark size={64} settle />
            <h1>{copy.home.heroTitle}</h1>
            <p className="muted">{copy.home.heroLine}</p>
            {/* An instruction, not an error: a light line on the navy card, said aloud. */}
            {needsIdentity && (
              <p className="small hero-note" role="status">
                {ctx.route.name === "join" ? copy.workspace.joinSignIn : copy.home.needsIdentity}
              </p>
            )}
          </div>
        )}
        {/* onboarding-empty-states: the three-step first run owns the rest of the page. */}
        <FirstRun
          identity={identity}
          me={me}
          meError={meError}
          onRetry={onRetry}
          identityStep={<IdentityForm identity={identity} me={me} />}
        />
        {/* the desk: one agent that looks answers up, asks a person, and follows up */}
        {identity && <AskDesk identity={identity} me={me} />}
      </div>
    </Shell>
  );
}

function IdentityForm({ identity, me }: { identity: Identity | null; me: Me | null }) {
  const [name, setName] = useState(identity?.name ?? "");
  const [userId, setUserId] = useState(identity?.userId ?? "");
  const [userTouched, setUserTouched] = useState(Boolean(identity));
  const [token, setToken] = useState(identity?.token ?? "");
  const [editing, setEditing] = useState(!identity);
  // What stopped the last Continue: which field, so the message is tied to it and it gets focus.
  const [missing, setMissing] = useState<"name" | "userId" | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const userInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  // Identity (auth.ts): under single sign-on the step is one button, not a form; under
  // Supabase Auth (supabase.ts) it is an email and the code it receives.
  const auth = useAuthInfo();
  if (auth?.mode === "oidc") return <SsoSignIn identity={identity} me={me} auth={auth} />;
  if (auth?.mode === "supabase") return <SupabaseSignIn identity={identity} me={me} auth={auth} />;
  // Built-in accounts (accounts.ts): an email and a password the server itself keeps.
  if (auth?.mode === "accounts") return <AccountSignIn identity={identity} me={me} auth={auth} />;
  if (!auth && !identity) return <SignInPending />;
  if (identity && !editing)
    return (
      <p className="row muted">
        <span className="grow">
          {copy.home.signedInAs(identity.name)} <span className="mono">{identity.userId}</span>
          {/* On a server of workspaces nobody owns a session by being first in: say nothing. */}
          {me && !me.user && me.tenancy !== "workspaces" && copy.home.unknownToServer}
        </span>
        <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>
          {copy.home.change}
        </button>
      </p>
    );
  return (
    <form
      className="form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const id = (userId || slugify(name)).trim();
        if (!name.trim()) {
          setMissing("name");
          nameInput.current?.focus();
          return;
        }
        if (!id) {
          setMissing("userId");
          userInput.current?.focus();
          return;
        }
        setMissing(null);
        saveIdentity({ name: name.trim(), userId: id, token: token.trim() });
        setEditing(false);
      }}
    >
      <label className="field">
        <span>{copy.home.yourName}</span>
        <input
          ref={nameInput}
          className="input"
          value={name}
          autoComplete="name"
          required
          aria-invalid={missing === "name" || undefined}
          aria-describedby={missing === "name" ? errorId : undefined}
          onChange={(e) => {
            setName(e.target.value);
            if (missing === "name") setMissing(null);
            if (!userTouched) setUserId(slugify(e.target.value));
          }}
        />
      </label>
      <label className="field">
        <span>{copy.home.userId}</span>
        <input
          ref={userInput}
          className="input mono"
          value={userId}
          placeholder={copy.home.userIdHint}
          required
          aria-invalid={missing === "userId" || undefined}
          aria-describedby={missing === "userId" ? errorId : undefined}
          onChange={(e) => {
            setUserTouched(true);
            if (missing === "userId") setMissing(null);
            setUserId(slugify(e.target.value));
          }}
        />
      </label>
      <label className="field">
        <span>{copy.home.token}</span>
        <input
          className="input"
          type="password"
          value={token}
          autoComplete="off"
          placeholder={copy.home.tokenHint}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      {missing && (
        <p className="small danger" role="alert" id={errorId}>
          {missing === "name" ? copy.home.needName : copy.home.needUserId}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn primary">
          {copy.home.continue}
        </button>
        {identity && (
          <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
            {copy.home.cancel}
          </button>
        )}
      </div>
    </form>
  );
}
