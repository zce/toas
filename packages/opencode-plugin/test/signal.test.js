import { describe, expect, test } from "bun:test";
import { AttemptSignal } from "../../core/signal.js";

describe("AttemptSignal", () => {
  test("fires listeners once and supports removal and late listeners", () => {
    const signal = new AttemptSignal();
    const calls = [];
    const listener = () => calls.push("a");
    signal.addEventListener("abort", listener);
    signal.addEventListener("abort", () => calls.push("b"));
    signal.removeEventListener("abort", listener);
    expect(signal.aborted).toBe(false);
    signal.abort();
    signal.abort();
    expect(signal.aborted).toBe(true);
    expect(calls).toEqual(["b"]);
    signal.addEventListener("abort", () => calls.push("late"));
    expect(calls).toEqual(["b", "late"]);
  });
});