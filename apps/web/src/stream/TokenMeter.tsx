/**
 * The title row's token chip (token-meter): "12.4k tokens" with a faint percent over a 3 px
 * hairline that carries the 80 % tick, colour only when the budget turns, a pulsing apricot dot
 * while a turn spends. Hover or focus opens the breakdown, a tap pins it and Escape puts it away
 * without moving the pointer or the focus (it comes back on the next hover or focus); `open`
 * keeps it shown, as the drawer's Usage block does. The popover keeps one fixed shape so the eye
 * lands in the same place every session: head · the spend ring beside four rows including zeros
 * · rule · budget · consequence · foot. The ring (SpendRing) fills against the budget and the
 * rows are its legend; the budget counts input and output only, so cache never moves the fill.
 */
import { budgetStatus, compactTokens, formatTokens } from "@henosis/kernel";
import type { Usage } from "@henosis/protocol";
import { useEffect, useState } from "react";
import { copy } from "../copy.js";
import { SpendRing } from "../SpendRing.js";

/** Warn at 80% of a budget, danger past it. */
export const BUDGET_WARN = 0.8;

export function TokenMeter({
  usage,
  budget = null,
  open = false,
  live = false,
  session,
  turn,
  onDetails,
}: {
  /** Opens the drawer's Usage block; the foot's "Usage in Details" is offered only with it. */
  onDetails?: (() => void) | undefined;
  usage: Usage;
  budget?: number | null;
  /** Keep the breakdown shown inline (the drawer's Usage block). */
  open?: boolean;
  /** A turn is spending now: the hairline weaves and the dot pulses. */
  live?: boolean;
  /** The popover's head: the session's name and the turn. */
  session?: string | undefined;
  turn?: number | undefined;
}) {
  const [pinned, setPinned] = useState(false);
  // Hovered or holding focus: the breakdown is up, so Escape has something to put away.
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  // Escape was pressed: hidden until the pointer and the focus have both left, or a click pins it.
  const [shut, setShut] = useState(false);
  const up = !open && !shut && (pinned || hover || focus);
  useEffect(() => {
    if (!up) return;
    // Capture, so the breakdown goes before anything under it hears the key (an open drawer).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPinned(false);
      // Pinned and left behind, there is nothing to stay hidden from: the next hover opens it.
      setShut(hover || focus);
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [up, hover, focus]);
  const leave = (stillThere: boolean) => {
    if (!stillThere) setShut(false);
  };
  const b = budgetStatus({ usage, policy: { tokenBudget: budget } });
  const pct = b.budget === null ? null : Math.round(b.fraction * 100);
  const none = b.used === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0;
  const tone = b.over ? " over" : pct !== null && b.fraction >= BUDGET_WARN ? " warn" : "";
  const cls = `meter${none ? " none" : ""}${live ? " live" : ""}${tone}${open ? " open" : pinned ? " pinned" : ""}${shut && !open ? " shut" : ""}`;
  const rows: [string, string, number][] = [
    ["in", copy.usage.input, usage.input],
    ["out", copy.usage.output, usage.output],
    ["cache", copy.usage.cacheRead, usage.cacheRead],
    ["write", copy.usage.cacheWrite, usage.cacheWrite],
  ];
  const left = b.budget === null ? null : Math.max(0, b.budget - b.used);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the span only notices the pointer and the focus its chip already takes; the chip is the control
    <span
      className={cls}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        leave(focus);
      }}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        setFocus(false);
        leave(hover);
      }}
    >
      <button
        type="button"
        className="tchip"
        aria-label={copy.usage.label(formatTokens(b.used), pct)}
        aria-expanded={open || pinned}
        onClick={() => {
          setShut(false);
          setPinned((v) => !v);
        }}
      >
        {live && <i className="spend" aria-hidden="true" />}
        {copy.usage.chip(compactTokens(b.used))}
        {pct !== null && <span className="pct">{pct}%</span>}
      </button>
      {b.budget !== null && (
        // biome-ignore lint/a11y/useSemanticElements: the hairline is drawn; the meter role names it beside the chip's colour
        <span
          className={`hair${live ? " live" : ""}${tone}`}
          role="meter"
          aria-label={copy.usage.budget}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, Math.round(b.fraction * 100))}
        >
          <i style={{ "--spent": `${Math.min(100, Math.round(b.fraction * 100))}%` } as never} />
        </span>
      )}
      <div className="pop" role="dialog" aria-label={copy.usage.breakdown}>
        <div className="head">
          <span className="serif">{session ?? copy.usage.thisSession}</span>
          <span className="turn">
            {turn !== undefined ? copy.usage.turn(turn).toLowerCase() : ""}
            {live ? ` · ${copy.usage.live}` : ""}
          </span>
        </div>
        <div className="spend-fig">
          <SpendRing
            size="meter"
            input={usage.input}
            output={usage.output}
            cacheRead={usage.cacheRead}
            budget={b.budget}
            live={live}
            what={session ?? copy.usage.thisSession}
          />
          <div className="spend-rows">
            {rows.map(([k, label, n]) => (
              <div className="kv" key={k}>
                <span className={`spend-key key-${k}`} aria-hidden="true" />
                <span>{label}</span>
                <span className="v">{formatTokens(n)}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="rule" />
        <div className="bud">
          <div className="row">
            <span>{copy.usage.budget}</span>
            <span className="v">
              {b.budget === null || pct === null
                ? copy.usage.noBudget
                : copy.usage.ofBudget(formatTokens(b.used), formatTokens(b.budget), pct)}
            </span>
          </div>
          <div className="left">
            {b.budget === null ? (
              copy.usage.softNone
            ) : b.over ? (
              <>
                <b>{copy.usage.over}</b> · {copy.usage.soft}
              </>
            ) : (
              <>
                {copy.usage.about} <b>{copy.usage.leftShort(compactTokens(left ?? 0))}</b> ·{" "}
                {copy.usage.cacheNotCounted}
              </>
            )}
          </div>
        </div>
        {!open && (
          <div className="foot">
            <span>
              <kbd>click</kbd> {pinned ? copy.usage.unpins : copy.usage.pins}
            </span>
            {onDetails && (
              <button type="button" className="linkish" onClick={onDetails}>
                {copy.usage.inDetails}
              </button>
            )}
          </div>
        )}
      </div>
    </span>
  );
}
