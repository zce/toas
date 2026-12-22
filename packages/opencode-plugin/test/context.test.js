import { describe, expect, test } from "bun:test";
import { resolveContext, resolveSessionContext } from "../src/context.js";

describe("Context composition", () => {
  test("trims user Context and preserves empty input", () => {
    expect(resolveContext({})).toEqual({ text: "" });
    expect(resolveContext({ configuredText: "   " })).toEqual({ text: "" });
    expect(resolveContext({ configuredText: "  Alpha beta  " })).toEqual({
      text: "Alpha beta",
    });
  });

  test("reserves a session Context seam without extracting anything yet", () => {
    expect(resolveSessionContext({ route: { sessionId: "s1" }, Sessions: {}, Timeline: {} })).toBeNull();
    expect(resolveContext({ configuredText: "Alpha", sessionContext: null })).toEqual({
      text: "Alpha",
    });
  });

  test("can combine future session Context sections", () => {
    expect(
      resolveContext({ configuredText: "Alpha", sessionContext: { text: " Beta " } })
    ).toEqual({ text: "Alpha\n\nBeta" });
    expect(
      resolveContext({ configuredText: "", sessionContext: ["one", "two"] })
    ).toEqual({ text: "one\n\ntwo" });
  });
});