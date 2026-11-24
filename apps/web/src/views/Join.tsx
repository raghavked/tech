/**
 * #/join/<token>: where an invitation link to a workspace lands. Says where it leads and who
 * sent it, and joins on one press; a link that is used up, expired, withdrawn, wrong, or made
 * for someone else says so, and a server that did not answer says that instead and offers to
 * try again. A person who is not signed in yet signs in on the home page first and comes back.
 */
import { useRef, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import { api, useFetch } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { navigate, paths } from "../router.js";
import { Loader, Mark } from "../ui.js";
import { reloadMe, reloadWorkspaces } from "../workspaces.js";

const c = copy.workspace;

/** The way out every dead end offers. */
function HomeLink({ primary = false }: { primary?: boolean }) {
  return (
    <a className={`btn${primary ? " primary" : ""}`} href={paths.home()}>
      {copy.home.title}
    </a>
  );
}

export function Join({
  token,
  identity,
  ctx,
}: {
  token: string;
  identity: Identity;
  ctx: ShellContext;
}) {
  const found = useFetch(() => api.invite(identity.userId, token), token);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);
  const invite = found.data;
  const openWorkspace = (workspace: { teams: { projects: { id: string }[] }[] }) => {
    const first = workspace.teams.flatMap((t) => t.projects)[0];
    navigate(first ? paths.fleet(first.id) : paths.home());
  };
  const join = () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    api
      .acceptInvite(identity.userId, token, identity.name)
      .then(async (res) => {
        reloadWorkspaces();
        // The page goes into the workspace only once it knows the person is in it; sooner, it
        // would read the route against the projects they had before joining.
        await reloadMe();
        openWorkspace(res.workspace);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        sent.current = false;
        setBusy(false);
      });
  };
  // Only "no such invitation" (404) says the link is wrong; anything else is the server's
  // bad moment, and the link may be fine.
  const missing = found.status === 404;
  const forYou = invite?.forYou !== false;
  return (
    <Shell ctx={ctx} title={c.joinTitle}>
      <div className="column page join">
        <div className="hero hero-card ws-join">
          <Mark size={64} settle />
          {found.loading && !invite && <Loader kind="orbit" label={c.joining} />}
          {found.error && !invite && !found.loading && (
            <>
              <h1>{c.joinTitle}</h1>
              <p className="muted" role="alert">
                {missing ? c.joinMissing : c.joinUnreachable}
              </p>
              <div className="row">
                {!missing && (
                  <button type="button" className="btn primary" onClick={found.reload}>
                    {c.tryAgain}
                  </button>
                )}
                <HomeLink />
              </div>
            </>
          )}
          {invite && (
            <>
              <h1>{c.joinAsk(invite.workspace.name)}</h1>
              {invite.member ? (
                <>
                  <p className="muted">{c.joinMember(invite.workspace.name)}</p>
                  <a className="btn primary" href={paths.home()}>
                    {c.open}
                  </a>
                </>
              ) : invite.state !== "open" ? (
                <>
                  <p className="muted" role="alert">
                    {c.joinGone(invite.state)}
                  </p>
                  <HomeLink />
                </>
              ) : !forYou && invite.email ? (
                // Made for another address: no button the server would only refuse.
                <>
                  <p className="muted" role="status">
                    {c.joinNotYou(invite.email)}
                  </p>
                  <HomeLink />
                </>
              ) : (
                <>
                  <p className="muted">
                    {c.joinLine(invite.invitedBy, invite.role)}
                    {invite.email ? ` ${c.joinEmail(invite.email)}` : ""}
                  </p>
                  <button
                    type="button"
                    className="btn primary"
                    aria-disabled={busy || undefined}
                    onClick={join}
                  >
                    {busy ? c.joining : c.join}
                  </button>
                </>
              )}
              {error && (
                <p className="small danger" role="alert">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </Shell>
  );
}
