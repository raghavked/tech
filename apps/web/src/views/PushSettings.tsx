/**
 * Settings, Notifications, "When the app is closed" (docs/30_notifications.md): turn notices
 * on or off for this device, the list of the person's devices with when each was last
 * reached, quiet hours, and whether mail is wanted. The browser's permission prompt is
 * raised by the "Turn on" button and by nothing else.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { copy } from "../copy.js";
import { useIdentity } from "../identity.js";
import { ago } from "../inbox.js";
import {
  type DeviceState,
  deviceState,
  deviceTimeZone,
  fetchPush,
  type PushDevice,
  type PushView,
  type QuietHours,
  removeDevice,
  savePushPrefs,
  sendTest,
  thisDeviceId,
  turnOff,
  turnOn,
} from "../push.js";
import { ICONS, Icon, toast } from "../ui.js";

const c = copy.push;

export function PushSettings() {
  const identity = useIdentity();
  const me = identity?.userId ?? null;
  const [view, setView] = useState<PushView | null>(null);
  const [state, setState] = useState<DeviceState | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!me) return;
    let alive = true;
    setFailed(false);
    fetchPush()
      .then((v) => alive && setView(v))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [me]);

  useEffect(() => {
    if (!view) return;
    let alive = true;
    deviceState(view).then((s) => alive && setState(s));
    return () => {
      alive = false;
    };
  }, [view]);

  /** One change at a time; what the server refuses is said under the rows, in its own sentence. */
  const act = useCallback((work: () => Promise<PushView | undefined>, done?: string) => {
    setBusy(true);
    setError(null);
    work()
      .then((v) => {
        if (v) setView(v);
        if (done) toast(done);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }, []);

  if (!me) return null;
  return (
    <section className="group push-card" aria-busy={busy}>
      <h2>{c.title}</h2>
      <p className="push-lead">{c.lead}</p>
      {failed && (
        <p className="push-error" role="alert">
          {c.loadFailed}
        </p>
      )}
      {!view && !failed && <p className="push-lead">{c.loading}</p>}
      {view && (
        <>
          <div className="list">
            <ThisDevice
              view={view}
              state={state}
              busy={busy}
              onTurnOn={() => act(() => turnOn(view), c.turnedOn)}
              onTurnOff={() => act(() => turnOff(), c.turnedOff)}
              // The list is read again a moment later, so "last reached" shows the test arrive.
              onTest={(id) =>
                act(
                  () =>
                    sendTest(id)
                      .then(() => new Promise((r) => setTimeout(r, 1200)))
                      .then(fetchPush),
                  c.testSent,
                )
              }
            />
            <Quiet view={view} busy={busy} save={(quiet) => act(() => savePushPrefs({ quiet }))} />
            <Email view={view} busy={busy} save={(email) => act(() => savePushPrefs({ email }))} />
          </div>
          {error && (
            <p className="push-error" role="alert">
              {error}
            </p>
          )}
          <Devices
            view={view}
            here={state === "on" ? thisDeviceId() : null}
            busy={busy}
            onRemove={(d) => act(() => removeDevice(d.id), c.removed(d.label))}
          />
        </>
      )}
    </section>
  );
}

function ThisDevice({
  view,
  state,
  busy,
  onTurnOn,
  onTurnOff,
  onTest,
}: {
  view: PushView;
  state: DeviceState | null;
  busy: boolean;
  onTurnOn: () => void;
  onTurnOff: () => void;
  onTest: (id: string) => void;
}) {
  const id = thisDeviceId();
  const mine = view.devices.find((d) => d.id === id);
  return (
    <div className="rowitem push-row" data-push-state={state ?? "reading"}>
      <span className="push-text">
        <span className="t">{c.thisDevice}</span>
        <span className="s push-wrap">{state ? c.state[state] : c.loading}</span>
      </span>
      <span className="push-acts">
        {state === "off" && (
          <button type="button" className="btn sm primary" disabled={busy} onClick={onTurnOn}>
            <Icon d={ICONS.bell} size={14} />
            {c.turnOn}
          </button>
        )}
        {state === "on" && mine && (
          <>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => onTest(mine.id)}
            >
              {c.test}
            </button>
            <button type="button" className="btn sm" disabled={busy} onClick={onTurnOff}>
              {c.turnOff}
            </button>
          </>
        )}
      </span>
    </div>
  );
}

function Quiet({
  view,
  busy,
  save,
}: {
  view: PushView;
  busy: boolean;
  save: (quiet: QuietHours) => void;
}) {
  const q = view.quiet;
  const startId = useId();
  const endId = useId();
  // The times are the person's own: saved with the time zone of the device they are set on.
  const set = (next: Partial<QuietHours>) => save({ ...q, ...next, tz: deviceTimeZone() });
  const time = (v: string) => /^\d\d:\d\d$/.test(v);
  return (
    <div className="rowitem push-row">
      <span className="push-text">
        <span className="t">{c.quiet.title}</span>
        <span className="s push-wrap">{q.on ? c.quiet.on(q.start, q.end, q.tz) : c.quiet.off}</span>
        {q.on && (
          <span className="push-times">
            <label htmlFor={startId}>{c.quiet.from}</label>
            <input
              id={startId}
              type="time"
              className="input sm tnum"
              aria-label={c.quiet.start}
              value={q.start}
              disabled={busy}
              onChange={(e) => time(e.target.value) && set({ start: e.target.value })}
            />
            <label htmlFor={endId}>{c.quiet.to}</label>
            <input
              id={endId}
              type="time"
              className="input sm tnum"
              aria-label={c.quiet.end}
              value={q.end}
              disabled={busy}
              onChange={(e) => time(e.target.value) && set({ end: e.target.value })}
            />
          </span>
        )}
      </span>
      <input
        type="checkbox"
        className="switch"
        aria-label={c.quiet.switch}
        checked={q.on}
        disabled={busy}
        onChange={(e) => set({ on: e.target.checked })}
      />
    </div>
  );
}

function Email({
  view,
  busy,
  save,
}: {
  view: PushView;
  busy: boolean;
  save: (on: boolean) => void;
}) {
  const e = view.email;
  const can = e.available && e.address !== null;
  const detail = !e.available
    ? c.email.noMailer
    : e.address === null
      ? c.email.noAddress
      : e.on
        ? c.email.on(e.address)
        : c.email.off(e.address);
  return (
    <div className="rowitem push-row">
      <span className="push-text">
        <span className="t">{c.email.title}</span>
        <span className="s push-wrap">{detail}</span>
      </span>
      <input
        type="checkbox"
        className="switch"
        aria-label={c.email.switch}
        checked={can && e.on}
        disabled={busy || !can}
        onChange={(ev) => save(ev.target.checked)}
      />
    </div>
  );
}

function Devices({
  view,
  here,
  busy,
  onRemove,
}: {
  view: PushView;
  here: string | null;
  busy: boolean;
  onRemove: (d: PushDevice) => void;
}) {
  const now = Date.now();
  return (
    <div className="push-devices">
      <h3>{c.devices}</h3>
      {view.devices.length === 0 ? (
        <p className="push-lead">{c.noDevices}</p>
      ) : (
        <ul className="list push-list">
          {view.devices.map((d) => (
            <li key={d.id} className="rowitem push-row" data-device={d.id}>
              <span className="push-text">
                <span className="t">
                  {d.label}
                  {d.id === here && <span className="push-here">{c.here}</span>}
                </span>
                <span className="s push-wrap">
                  {c.platform[d.platform]}
                  {" · "}
                  {!d.reachable
                    ? c.notReachable
                    : d.refused
                      ? c.refused
                      : d.lastReachedAt
                        ? c.reached(ago(d.lastReachedAt, now))
                        : c.neverReached}
                </span>
              </span>
              {d.id !== here && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  aria-label={c.removeLabel(d.label)}
                  onClick={() => onRemove(d)}
                >
                  {c.remove}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
