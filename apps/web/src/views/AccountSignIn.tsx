/**
 * The identity step when the server keeps its own accounts (accounts.ts): one form with two
 * states, Sign in and Create account, the way back in for someone who lost their password,
 * and Settings' Account section (name, password, sign out everywhere). Home.tsx shows
 * `AccountSignIn` in place of the dev form when GET /api/auth says `accounts`; the other
 * modes' steps are untouched.
 *
 * A refusal is tied to the field it is about (`aria-invalid`, `aria-describedby`) and focus
 * goes there. The fields carry the autocomplete names a password manager fills and saves by:
 * `username` with `current-password` to sign in, `email` and `name` with `new-password` to
 * create an account or set a new password.
 */
import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type AccountField,
  AccountRefusal,
  changePassword,
  confirmEmail,
  refreshAccount,
  rename,
  requestReset,
  resendCode,
  resetPassword,
  resetTokenOf,
  signIn,
  signOutAccount,
  signOutEverywhere,
  signUp,
  useAccount,
} from "../accounts.js";
import type { Me } from "../api.js";
import type { AuthInfo } from "../auth.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { navigate, parseHash, paths } from "../router.js";

const c = copy.accounts;
const PASSWORD_MIN = 10;

type Problem = { field: AccountField | null; message: string } | null;

function problemOf(err: unknown): Problem {
  if (err instanceof AccountRefusal) return { field: err.field, message: err.message };
  return { field: null, message: err instanceof Error ? err.message : String(err) };
}

/** The address of the page, followed as it changes (a reset link is read from it). */
function useHash(): string {
  return useSyncExternalStore(
    (fn) => {
      addEventListener("hashchange", fn);
      return () => removeEventListener("hashchange", fn);
    },
    () => location.hash,
    () => "#/",
  );
}

/** The invitation this person arrived with: the one in the address, or the one kept for after sign-in. */
function invitationHere(): string | null {
  const route = parseHash(location.hash);
  if (route.name === "join") return route.token;
  try {
    return localStorage.getItem("henosis.join");
  } catch {
    return null;
  }
}

function FieldError({ id, problem }: { id: string; problem: Problem }) {
  if (!problem) return null;
  return (
    <p className="small danger" role="alert" id={id}>
      {problem.message}
    </p>
  );
}

/** A password field with a Show toggle; the label names the field alone, not the toggle. */
function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  inputRef,
  invalid,
  describedBy,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: "current-password" | "new-password";
  inputRef?: RefObject<HTMLInputElement | null>;
  invalid?: boolean;
  describedBy?: string | undefined;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <span className="acct-pass">
        <input
          ref={inputRef}
          id={id}
          className="input"
          type={shown ? "text" : "password"}
          value={value}
          autoComplete={autoComplete}
          autoCapitalize="none"
          spellCheck={false}
          required
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          className="btn ghost sm"
          aria-pressed={shown}
          aria-label={shown ? c.hidePassword : c.showPassword}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? c.hide : c.show}
        </button>
      </span>
    </div>
  );
}

/** One request at a time, with what stopped the last one. */
function useWork() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>(null);
  const sent = useRef(false);
  const run = (work: () => Promise<unknown>, then?: () => void) => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setProblem(null);
    work()
      .then(() => then?.())
      .catch((err: unknown) => setProblem(problemOf(err)))
      .finally(() => {
        sent.current = false;
        setBusy(false);
      });
  };
  return { busy, problem, setProblem, run };
}

export function AccountSignIn({
  identity,
  auth,
}: {
  identity: Identity | null;
  me: Me | null;
  auth: AuthInfo;
}) {
  const linkToken = resetTokenOf(useHash());
  const { account, mail } = useAccount();
  // What the last step left to say on the sign-in form ("Your password is changed").
  const [notice, setNotice] = useState<string | null>(null);
  if (linkToken)
    return (
      <NewPassword
        token={linkToken}
        onDone={() => {
          setNotice(c.resetDone);
          // The link ended every session of the account, this browser's too.
          if (identity) signOutAccount();
          navigate(paths.home());
        }}
      />
    );
  if (identity)
    return (
      <div className="acct">
        <p className="row muted">
          <span className="grow">
            {c.signedInAs(identity.name)}
            {account && <span className="acct-email"> · {account.email}</span>}
          </span>
          <button type="button" className="btn ghost sm" onClick={() => signOutAccount()}>
            {c.signOut}
          </button>
        </p>
        {mail && account && !account.emailProven && <ConfirmEmail email={account.email} />}
      </div>
    );
  return <SignInForm auth={auth} notice={notice} onNotice={setNotice} />;
}

function SignInForm({
  auth,
  notice,
  onNotice,
}: {
  auth: AuthInfo;
  notice: string | null;
  onNotice: (n: string | null) => void;
}) {
  const [mode, setMode] = useState<"signin" | "create" | "forgot">("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  /** forgot: the code was asked for, and the form now takes it with a new password. */
  const [codeSent, setCodeSent] = useState(false);
  /** No mailer here: the plain sentence about who can reset a password. */
  const [askOperator, setAskOperator] = useState(false);
  const { busy, problem, setProblem, run } = useWork();
  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const ruleId = useId();
  const invite = invitationHere();
  const closed = mode === "create" && auth.signup === "closed" && !invite;
  // Which field a refusal is about; one that names none is about the password when signing
  // in (the one sentence for both halves) and about the first field otherwise.
  const at: AccountField | null = problem
    ? (problem.field ??
      (mode === "signin" ? "password" : mode === "create" ? "name" : codeSent ? "code" : "email"))
    : null;
  const inputOf = (field: AccountField | null) =>
    field === "name"
      ? nameInput
      : field === "email"
        ? emailInput
        : field === "code"
          ? codeInput
          : passwordInput;
  // Focus follows a refusal to its field, and a change of state to the state's first field.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refusal itself is the trigger
  useEffect(() => {
    if (problem) inputOf(at).current?.focus();
  }, [problem]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    (mode === "create" ? nameInput : codeSent ? codeInput : emailInput).current?.focus();
  }, [mode, codeSent]);
  const go = (next: "signin" | "create" | "forgot") => {
    setMode(next);
    setProblem(null);
    setPassword("");
    setCode("");
    setCodeSent(false);
    setAskOperator(false);
    if (next !== "signin") onNotice(null);
  };
  const missing = (): Problem => {
    if (mode === "create" && !name.trim()) return { field: "name", message: c.needName };
    if (!email.trim()) return { field: "email", message: c.needEmail };
    if (mode === "forgot" && !codeSent) return null;
    if (!password) return { field: "password", message: c.needPassword };
    if (mode !== "signin" && [...password].length < PASSWORD_MIN)
      return { field: "password", message: c.tooShort };
    return null;
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const lacking = missing();
    if (lacking) {
      setProblem(lacking);
      return;
    }
    const address = email.trim();
    if (mode === "signin") run(() => signIn(auth, address, password));
    else if (mode === "create")
      run(() => signUp(auth, { name: name.trim(), email: address, password, invite }));
    else if (!codeSent)
      run(
        () => requestReset(address),
        () => setCodeSent(true),
      );
    else
      run(
        () => resetPassword({ email: address, code: code.trim(), password }),
        () => {
          go("signin");
          onNotice(c.resetDone);
        },
      );
  };
  const describe = (field: AccountField, extra?: string) =>
    [at === field ? errorId : null, extra].filter(Boolean).join(" ") || undefined;
  const error = (field: AccountField) =>
    at === field && <FieldError id={errorId} problem={problem} />;
  const creating = mode === "create";
  const resetting = mode === "forgot" && codeSent;
  return (
    <form className="form acct" noValidate onSubmit={submit}>
      <p className="small muted" role={notice || resetting ? "status" : undefined}>
        {notice ??
          (mode === "signin"
            ? c.signInLine
            : creating
              ? closed
                ? c.closedLine
                : c.createLine
              : resetting
                ? c.resetSent(email.trim())
                : c.resetLine)}
      </p>
      {!closed && (
        <>
          {creating && (
            <label className="field">
              <span>{c.name}</span>
              <input
                ref={nameInput}
                className="input"
                value={name}
                autoComplete="name"
                required
                aria-invalid={at === "name" || undefined}
                aria-describedby={describe("name")}
                onChange={(e) => setName(e.target.value)}
              />
              {error("name")}
            </label>
          )}
          <label className="field">
            <span>{c.email}</span>
            <input
              ref={emailInput}
              className="input"
              type="email"
              inputMode="email"
              value={email}
              // A password manager files the pair under this field: the username when signing
              // in, the email when the account is being made.
              autoComplete={creating ? "email" : "username"}
              autoCapitalize="none"
              spellCheck={false}
              required
              disabled={resetting}
              aria-invalid={at === "email" || undefined}
              aria-describedby={describe("email")}
              onChange={(e) => setEmail(e.target.value)}
            />
            {error("email")}
          </label>
          {resetting && (
            <label className="field">
              <span>{c.code}</span>
              <input
                ref={codeInput}
                className="input tnum"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder={c.codeHint}
                value={code}
                maxLength={12}
                required
                aria-invalid={at === "code" || undefined}
                aria-describedby={describe("code")}
                onChange={(e) => setCode(e.target.value.replace(/\s+/g, ""))}
              />
              {error("code")}
            </label>
          )}
          {(mode !== "forgot" || resetting) && (
            <div className="acct-field">
              <PasswordField
                label={mode === "forgot" ? c.newPassword : c.password}
                value={password}
                onChange={setPassword}
                autoComplete={mode === "signin" ? "current-password" : "new-password"}
                inputRef={passwordInput}
                invalid={at === "password"}
                describedBy={describe("password", mode === "signin" ? undefined : ruleId)}
              />
              {mode !== "signin" && (
                <p className="small muted" id={ruleId}>
                  {c.rule}
                </p>
              )}
              {error("password")}
            </div>
          )}
          <div className="row">
            <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
              {mode === "signin"
                ? busy
                  ? c.signingIn
                  : c.signIn
                : creating
                  ? busy
                    ? c.creating
                    : c.create
                  : resetting
                    ? busy
                      ? c.saving
                      : c.setPassword
                    : busy
                      ? c.sending
                      : c.sendCode}
            </button>
          </div>
        </>
      )}
      <p className="small muted acct-switch">
        {mode === "signin" ? (
          <>
            <span>
              {c.newHere}{" "}
              <button type="button" className="linkish" onClick={() => go("create")}>
                {c.create}
              </button>
            </span>
            <button
              type="button"
              className="linkish"
              aria-expanded={auth.mail ? undefined : askOperator}
              onClick={() => (auth.mail ? go("forgot") : setAskOperator((v) => !v))}
            >
              {c.forgot}
            </button>
          </>
        ) : (
          <span>
            {creating ? `${c.haveOne} ` : ""}
            <button type="button" className="linkish" onClick={() => go("signin")}>
              {creating ? c.signIn : c.backToSignIn}
            </button>
          </span>
        )}
      </p>
      {askOperator && mode === "signin" && (
        <p className="small muted" role="status">
          {c.askOperator}
        </p>
      )}
    </form>
  );
}

/** `#/reset/<token>`: the one-time link an operator made sets a new password. */
function NewPassword({ token, onDone }: { token: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const { busy, problem, setProblem, run } = useWork();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const ruleId = useId();
  useEffect(() => {
    if (problem) input.current?.focus();
  }, [problem]);
  return (
    <form
      className="form acct"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if ([...password].length < PASSWORD_MIN) {
          setProblem({ field: "password", message: c.tooShort });
          return;
        }
        run(() => resetPassword({ token, password }), onDone);
      }}
    >
      <p className="small muted">{c.linkLine}</p>
      <div className="acct-field">
        <PasswordField
          label={c.newPassword}
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          inputRef={input}
          invalid={Boolean(problem)}
          describedBy={[problem ? errorId : null, ruleId].filter(Boolean).join(" ")}
        />
        <p className="small muted" id={ruleId}>
          {c.rule}
        </p>
        <FieldError id={errorId} problem={problem} />
      </div>
      <div className="row">
        <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
          {busy ? c.saving : c.setPassword}
        </button>
        <a className="btn ghost" href={paths.home()}>
          {c.backToSignIn}
        </a>
      </div>
    </form>
  );
}

/** An email nobody confirmed yet, where codes are mailed: asked for gently, never in the way. */
export function ConfirmEmail({ email }: { email: string }) {
  const [code, setCode] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const { busy, problem, run } = useWork();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => {
    if (problem) input.current?.focus();
  }, [problem]);
  return (
    <form
      className="form acct acct-confirm"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setNote(null);
        if (code.trim()) run(() => confirmEmail(code.trim()));
      }}
    >
      <p className="small muted">{c.confirmLine(email)}</p>
      <label className="field">
        <span>{c.code}</span>
        <input
          ref={input}
          className="input tnum"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder={c.codeHint}
          value={code}
          maxLength={12}
          aria-invalid={Boolean(problem) || undefined}
          aria-describedby={problem ? errorId : undefined}
          onChange={(e) => setCode(e.target.value.replace(/\s+/g, ""))}
        />
        <FieldError id={errorId} problem={problem} />
      </label>
      <div className="row">
        <button type="submit" className="btn primary sm" aria-disabled={busy || undefined}>
          {busy ? c.confirming : c.confirm}
        </button>
        <button
          type="button"
          className="btn ghost sm"
          onClick={() =>
            run(
              () => resendCode(),
              () => setNote(c.sentAgain),
            )
          }
        >
          {c.sendAgain}
        </button>
      </div>
      {note && (
        <p className="small muted" role="status">
          {note}
        </p>
      )}
    </form>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="acct-card">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** Settings, "Account": the name, the password, and the way out of every session. */
export function AccountSettings({ identity }: { identity: Identity }) {
  const { account, mail } = useAccount();
  const mine = identity.provider === "accounts";
  useEffect(() => {
    if (mine) void refreshAccount();
  }, [mine]);
  if (!mine) return null;
  return (
    <section className="group acct acct-settings" id="account">
      <h2>{c.title}</h2>
      <NameForm name={identity.name} />
      <Card title={c.email}>
        <p className="acct-line">
          <span>{account?.email ?? ""}</span>
          {mail && account && (
            <span className={`status ${account.emailProven ? "on" : "idle"}`}>
              {account.emailProven ? c.emailProven : c.emailUnproven}
            </span>
          )}
        </p>
        {mail && account && !account.emailProven && <ConfirmEmail email={account.email} />}
      </Card>
      <PasswordForm email={account?.email ?? ""} />
      <Everywhere />
    </section>
  );
}

function NameForm({ name: current }: { name: string }) {
  const [name, setName] = useState(current);
  const [saved, setSaved] = useState(false);
  const { busy, problem, setProblem, run } = useWork();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => {
    if (problem) input.current?.focus();
  }, [problem]);
  return (
    <Card title={c.name}>
      <form
        className="acct-inline"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          if (!name.trim()) {
            setProblem({ field: "name", message: c.needName });
            return;
          }
          run(
            () => rename(name.trim()),
            () => setSaved(true),
          );
        }}
      >
        <input
          ref={input}
          className="input"
          aria-label={c.name}
          value={name}
          autoComplete="name"
          maxLength={80}
          aria-invalid={Boolean(problem) || undefined}
          aria-describedby={problem ? errorId : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setSaved(false);
          }}
        />
        <button
          type="submit"
          className="btn sm"
          aria-disabled={busy || undefined}
          disabled={name.trim() === current && !saved}
        >
          {busy ? c.saving : c.save}
        </button>
      </form>
      <FieldError id={errorId} problem={problem} />
      {saved && (
        <p className="small muted" role="status">
          {c.saved}
        </p>
      )}
    </Card>
  );
}

function PasswordForm({ email }: { email: string }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const { busy, problem, setProblem, run } = useWork();
  const currentInput = useRef<HTMLInputElement>(null);
  const nextInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const ruleId = useId();
  const at = problem ? (problem.field === "password" ? "next" : "current") : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refusal itself is the trigger
  useEffect(() => {
    if (problem) (at === "next" ? nextInput : currentInput).current?.focus();
  }, [problem]);
  return (
    <Card title={c.changePassword}>
      <form
        className="acct-stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setDone(null);
          if (!current) return setProblem({ field: "current", message: c.needPassword });
          if ([...next].length < PASSWORD_MIN)
            return setProblem({ field: "password", message: c.tooShort });
          run(
            () => changePassword(current, next).then((ended) => setDone(c.passwordChanged(ended))),
            () => {
              setCurrent("");
              setNext("");
            },
          );
        }}
      >
        {/* The account the pair belongs to, for a password manager; nobody types in it. */}
        <input
          type="email"
          autoComplete="username"
          value={email}
          readOnly
          hidden
          aria-hidden="true"
          tabIndex={-1}
        />
        <div className="acct-field">
          <PasswordField
            label={c.currentPassword}
            value={current}
            onChange={setCurrent}
            autoComplete="current-password"
            inputRef={currentInput}
            invalid={at === "current"}
            describedBy={at === "current" ? errorId : undefined}
          />
          {at === "current" && <FieldError id={errorId} problem={problem} />}
        </div>
        <div className="acct-field">
          <PasswordField
            label={c.newPassword}
            value={next}
            onChange={setNext}
            autoComplete="new-password"
            inputRef={nextInput}
            invalid={at === "next"}
            describedBy={[at === "next" ? errorId : null, ruleId].filter(Boolean).join(" ")}
          />
          <p className="small muted" id={ruleId}>
            {c.rule}
          </p>
          {at === "next" && <FieldError id={errorId} problem={problem} />}
        </div>
        <div className="row">
          <button type="submit" className="btn sm" aria-disabled={busy || undefined}>
            {busy ? c.saving : c.changePassword}
          </button>
        </div>
        {done && (
          <p className="small muted" role="status">
            {done}
          </p>
        )}
      </form>
    </Card>
  );
}

function Everywhere() {
  const { busy, problem, run } = useWork();
  return (
    <Card title={c.everywhere}>
      <p className="small muted">{c.everywhereLine}</p>
      <div className="row">
        <button
          type="button"
          className="btn sm"
          aria-disabled={busy || undefined}
          onClick={() =>
            run(
              () => signOutEverywhere(),
              () => navigate(paths.home()),
            )
          }
        >
          {c.everywhere}
        </button>
      </div>
      {problem && (
        <p className="small danger" role="alert">
          {problem.message}
        </p>
      )}
    </Card>
  );
}
