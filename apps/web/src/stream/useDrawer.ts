/**
 * What every drawer of the session does when it opens and closes (Team | Details, Share, Export,
 * What it was told): the manners of the one sheet (Sheet.tsx), for a panel that is an aside
 * beside the stream on a wide window and a bottom sheet on a phone.
 */
import { type RefObject, useEffect, useRef } from "react";
import { useFrame } from "../breakpoints.js";

/** What sits above a drawer and takes Escape first: a sheet, the command palette, the tour. */
const ABOVE = ".sheet-wrap, .palette, .lookhere";

/** Make everything behind the drawer inert, up to the shell; the scrims stay live. Returns the undo. */
function inertBehind(drawer: HTMLElement): () => void {
  const hushed: HTMLElement[] = [];
  let node: HTMLElement = drawer;
  while (node.parentElement && !node.classList.contains("shell")) {
    for (const sib of Array.from(node.parentElement.children)) {
      if (sib === node || !(sib instanceof HTMLElement) || sib.inert) continue;
      if (sib.matches(".scrim, .sheet-wrap")) continue;
      sib.inert = true;
      hushed.push(sib);
    }
    node = node.parentElement;
  }
  return () => {
    for (const el of hushed) el.inert = false;
  };
}

export interface DrawerProps {
  ref: RefObject<HTMLElement | null>;
  tabIndex: -1;
  role?: "dialog";
  "aria-modal"?: true;
}

/**
 * A drawer behaves as the one sheet does: focus moves into it when it opens and back to what
 * opened it when it closes, and Escape closes it, from a field too. Where it covers the page
 * behind a scrim (the 720 overlay and the phone's bottom sheet) the page behind is inert; on a
 * phone it is a modal dialog by role as well. Spread the result on the drawer's root element.
 */
export function useDrawer(onClose: () => void): DrawerProps {
  const ref = useRef<HTMLElement>(null);
  const frame = useFrame();
  const covers = frame === "overlay" || frame === "phone";
  const close = useRef(onClose);
  close.current = onClose;
  // What had focus when the drawer was asked for, read before the page behind goes inert.
  const before = useRef<HTMLElement | null | undefined>(undefined);
  if (before.current === undefined) {
    before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  // Declared first, so on the way out the page is live again before focus goes back into it.
  useEffect(() => {
    const el = ref.current;
    if (!covers || !el) return;
    return inertBehind(el);
  }, [covers]);
  useEffect(() => {
    const el = ref.current;
    el?.focus({ preventScroll: true });
    // With focus inside the drawer, Escape is the drawer's: it closes before a toast on screen
    // hears the key. From anywhere else it waits its turn behind whatever sits above it.
    const onKeyInside = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(ABOVE)) return;
      e.preventDefault();
      close.current();
    };
    el?.addEventListener("keydown", onKeyInside);
    addEventListener("keydown", onKey);
    return () => {
      el?.removeEventListener("keydown", onKeyInside);
      removeEventListener("keydown", onKey);
      // Back to the control that opened it, unless the person has already moved on.
      const now = document.activeElement;
      if (!now || now === document.body) before.current?.focus({ preventScroll: true });
    };
  }, []);
  return {
    ref,
    tabIndex: -1,
    ...(frame === "phone" ? { role: "dialog" as const, "aria-modal": true as const } : {}),
  };
}
