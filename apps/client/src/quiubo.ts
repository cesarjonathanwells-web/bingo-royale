/**
 * Bingo Royale opened inside Quiubo. A friend arrives with a pass in the address, sits straight
 * down at one table, and leaves back to Quiubo. Import this before anything that keeps a session.
 */
export const inQuiubo = window.location.pathname === "/quiubo";

// Everything about this visit stays in memory: it never replaces the session of someone who also
// plays Bingo Royale on its own, and it works where browsers refuse storage to embedded pages.
if (inQuiubo) {
  const kept = new Map<string, string>();
  const memory: Storage = {
    get length() { return kept.size; },
    key: (index) => [...kept.keys()][index] ?? null,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, String(value)),
    removeItem: (key) => void kept.delete(key),
    clear: () => kept.clear(),
  };
  Object.defineProperty(window, "localStorage", { configurable: true, value: memory });
  if (window.parent === window) window.location.replace("/");
}

/** Read once and take it out of the address. `quiet` means the friend keeps Quiubo's sounds off. */
const arrival = new URLSearchParams(inQuiubo ? window.location.hash.slice(1) : "");
if (inQuiubo) window.history.replaceState(null, "", "/quiubo");
export const pass = arrival.get("pass") ?? "";
export const quiet = arrival.has("quiet");

/** Only Quiubo can show this page (see frame-ancestors on the server), and none of this is personal. */
export function tellQuiubo(bingo: "ready" | "failed" | "saved" | "leave"): void {
  window.parent.postMessage({ bingo }, "*");
}
