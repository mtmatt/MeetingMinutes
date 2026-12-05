import { useEffect } from "react";

/**
 * The new interface: the default, which a person can turn off in Settings. Its
 * styles apply under <html data-ui="next">. The choice lives with the account;
 * it is also kept in this browser ("next" or "old") so the page opens in the
 * right interface before the account has loaded, without a flash of the other.
 */
const KEY = "mm.ui";

/** The account's (or this browser's) choice; the new interface until told otherwise. */
let chosen = true;
/** Pages that always show the new look (the public price list), however many are open. */
let forced = 0;

function render() {
  if (chosen || forced > 0) document.documentElement.dataset.ui = "next";
  else delete document.documentElement.dataset.ui;
}

function apply(on: boolean) {
  chosen = on;
  render();
}

try {
  chosen = localStorage.getItem(KEY) !== "old";
} catch {
  /* storage blocked: the default, until the account has loaded */
}
render();

/** Applies the account's choice and remembers it in this browser. */
export function setNewUi(on: boolean) {
  apply(on);
  try {
    localStorage.setItem(KEY, on ? "next" : "old");
  } catch {
    /* ignore */
  }
}

/**
 * Shows the new look while the calling page is open, whatever the account's
 * choice: public pages that sit next to the landing page (which has it) use it
 * for everyone.
 */
export function useForceNewUi() {
  useEffect(() => {
    forced++;
    render();
    return () => {
      forced--;
      render();
    };
  }, []);
}
