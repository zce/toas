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

  test("isolates throwing listeners on abort and late registration", () => {
    const signal = new AttemptSignal();
    const calls = [];
    signal.addEventListener("abort", () => {
      throw new Error("broken listener");
    });
    signal.addEventListener("abort", () => calls.push("survived"));
    expect(() => signal.abort()).not.toThrow();
    expect(calls).toEqual(["survived"]);

    expect(() =>
      signal.addEventListener("abort", () => {
        throw new Error("late broken listener");
      })
    ).not.toThrow();
    signal.addEventListener("abort", () => calls.push("late survived"));
    expect(calls).toEqual(["survived", "late survived"]);
    signal.addEventListener("abort", null);
  });
});