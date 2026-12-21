import { useState } from "preact/hooks";
import { session } from "./store.ts";
import { APP_VERSION } from "./version.ts";

// Last loaded data, kept on this device per signed-in user, so a view can show it at once and refresh it in
// the background. Data saved by another app version is ignored: its shape may differ.
const PREFIX = "cache:";

/** Like useState, but starts from the value saved last time. */
export function useCached<T>(name: string, initial: T): [T, (v: T) => void] {
  const key = `${PREFIX}${session.value?.user.id ?? "anon"}:${name}`;
  const [v, setV] = useState<T>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { v: string; data: T } | null;
      return saved?.v === APP_VERSION ? saved.data : initial;
    } catch {
      return initial;
    }
  });
  return [v, (next: T) => {
    setV(next);
    try {
      localStorage.setItem(key, JSON.stringify({ v: APP_VERSION, data: next }));
    } catch {
      // Full or private mode: an older copy must not stay behind.
      try { localStorage.removeItem(key); } catch { /* no storage */ }
    }
  }];
}

/** Signed out: nothing of the household stays on the device. */
export function clearCache() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  } catch { /* no storage */ }
}
