import { useState } from "react";

/** An on/off choice remembered in this browser (a convenience: off until turned on once). */
export function useStoredFlag(key: string): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const set = (v: boolean) => {
    setOn(v);
    try {
      localStorage.setItem(key, v ? "1" : "0");
    } catch {
      /* private mode: only for this page */
    }
  };
  return [on, set];
}
