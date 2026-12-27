// Route snapshot and composer insertion rules.

export function normalizeRoute(route) {
  return {
    kind: typeof route?.kind === "string" ? route.kind : "",
    sessionId: typeof route?.sessionId === "string" ? route.sessionId : "",
    directory: typeof route?.directory === "string" ? route.directory : "",
    server: typeof route?.server === "string" ? route.server : "",
  };
}

export function sameRoute(a, b) {
  const left = normalizeRoute(a);
  const right = normalizeRoute(b);
  return (
    left.kind === right.kind &&
    left.sessionId === right.sessionId &&
    left.directory === right.directory &&
    left.server === right.server
  );
}

// Computes the text inserted into the composer, padded with spaces when the
// neighboring characters are not whitespace so words never glue together.
export function computeInsertion({ text = "", selection = null, words = "" } = {}) {
  const value = typeof text === "string" ? text : "";
  const content = typeof words === "string" ? words.trim() : "";
  if (!content) {
    return null;
  }

  const rawStart = Number.isFinite(selection?.start) ? selection.start : value.length;
  const rawStop = Number.isFinite(selection?.stop) ? selection.stop : rawStart;
  const start = Math.max(0, Math.min(value.length, Math.min(rawStart, rawStop)));
  const stop = Math.max(start, Math.min(value.length, Math.max(rawStart, rawStop)));
  const before = start > 0 ? value[start - 1] : "";
  const after = stop < value.length ? value[stop] : "";

  let insert = content;
  if (before && !/\s/.test(before)) {
    insert = " " + insert;
  }
  if (after && !/\s/.test(after)) {
    insert = insert + " ";
  }
  return { start, stop, insert };
}
