/**
 * Settings, Workspace, Network: whether the workspace's agents may run code in the model
 * provider's own sandbox (docs/21_network_and_guard.md, "Code at the provider"). Off until an
 * admin turns it on. A member reads it and changes nothing. The row says plainly where the
 * code runs and what does not rule it: the workspace's list of allowed hosts.
 */
import { copy } from "../copy.js";
import type { NetworkView } from "../network.js";
import { ICONS, Icon } from "../ui.js";

const c = copy.gaps.code;

export function ProviderCodeRow({
  view,
  admin,
  busy,
  labelId,
  onSet,
}: {
  view: NetworkView;
  admin: boolean;
  busy: boolean;
  labelId: string;
  onSet: (on: boolean) => void;
}) {
  const on = view.providerCode === true;
  return (
    <div className="net-row" data-provider-code={on ? "on" : "off"}>
      <span className="net-label" id={labelId}>
        <Icon d={ICONS.terminal} size={13} />
        {c.label}
      </span>
      {admin ? (
        <fieldset className="seg" aria-labelledby={labelId}>
          {([false, true] as const).map((want) => (
            <button
              key={String(want)}
              type="button"
              data-net-code={want ? "on" : "off"}
              className={on === want ? "on" : ""}
              aria-pressed={on === want}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy && on !== want) onSet(want);
              }}
            >
              {want ? c.on : c.off}
            </button>
          ))}
        </fieldset>
      ) : (
        <span className="net-value">{on ? c.on : c.off}</span>
      )}
      <p className="small muted net-wide">{c.line}</p>
      <p className="small muted net-wide">{c.held}</p>
      {!admin && <p className="small muted net-wide">{c.member}</p>}
      {on && view.providerCodeAvailable === false && (
        <p className="small net-wide net-warn">{c.unavailable}</p>
      )}
    </div>
  );
}
