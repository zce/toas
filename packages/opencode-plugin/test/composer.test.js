import { describe, expect, test } from "bun:test";
import { computeInsertion, normalizeRoute, sameRoute } from "../src/composer.js";

describe("route comparison", () => {
  test("normalizes missing fields and compares every route identity field", () => {
    const base = normalizeRoute({ kind: "session", sessionId: "s1", directory: "/w", server: "local" });
    expect(base).toEqual({
      kind: "session",
      sessionId: "s1",
      directory: "/w",
      server: "local",
    });
    expect(normalizeRoute({})).toEqual({ kind: "", sessionId: "", directory: "", server: "" });
    expect(sameRoute(base, { ...base })).toBe(true);
    expect(sameRoute(base, { ...base, server: "remote" })).toBe(false);
    expect(sameRoute(base, { ...base, sessionId: "s2" })).toBe(false);
    expect(sameRoute(base, { ...base, directory: "/other" })).toBe(false);
    expect(sameRoute(base, { ...base, kind: "draft" })).toBe(false);
  });
});

describe("composer insertion", () => {
  test("trims output and rejects empty text", () => {
    expect(computeInsertion({ text: "", selection: { start: 0, stop: 0 }, words: "   " })).toBeNull();
  });

  test("inserts without padding in empty text or whitespace", () => {
    expect(computeInsertion({ text: "", selection: { start: 0, stop: 0 }, words: "hi" })).toEqual({
      start: 0,
      stop: 0,
      insert: "hi",
    });
    expect(
      computeInsertion({ text: "hello ", selection: { start: 6, stop: 6 }, words: "world" })
    ).toEqual({ start: 6, stop: 6, insert: "world" });
  });

  test("adds spaces around adjacent non-whitespace characters", () => {
    expect(
      computeInsertion({ text: "hello", selection: { start: 5, stop: 5 }, words: "world" })
    ).toEqual({ start: 5, stop: 5, insert: " world" });
    expect(
      computeInsertion({ text: "hello", selection: { start: 0, stop: 0 }, words: "world" })
    ).toEqual({ start: 0, stop: 0, insert: "world " });
    expect(
      computeInsertion({ text: "hello world!", selection: { start: 6, stop: 11 }, words: "there" })
    ).toEqual({ start: 6, stop: 11, insert: "there " });
  });

  test("clamps and normalizes reversed selections", () => {
    expect(
      computeInsertion({ text: "abc", selection: { start: 99, stop: -5 }, words: "x" })
    ).toEqual({ start: 0, stop: 3, insert: "x" });
  });
});