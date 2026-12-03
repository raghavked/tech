/**
 * The busy line (busy.ts): one plain sentence at the top of the app while the server says it
 * is loading or has lost its database, with when the app tries again. It counts down by the
 * second and goes away with the first answer. It is a status, not an alert: nothing was lost
 * and nothing is asked of the person.
 */
import { useEffect, useState } from "react";
import { busyLine, useBusy } from "./busy.js";

export function BusyLine() {
  const busy = useBusy();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!busy) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [busy]);
  // The region is always in the page, so a screen reader hears the line when it appears.
  return (
    <div className={`busy-line${busy ? " on" : ""}`} role="status" aria-live="polite">
      {busy && (
        <>
          <span className="dot awaiting_approval" aria-hidden="true" />
          <span>{busyLine(busy, now)}</span>
        </>
      )}
    </div>
  );
}
