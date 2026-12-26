import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

describe("plugin runtime compatibility", () => {
  test("source avoids globalThis, which Psychoscript does not provide", () => {
    const files = readdirSync(join(root, "src")).filter((name) => name.endsWith(".js"));
    for (const name of files) {
      const source = readFileSync(join(root, "src", name), "utf8");
      expect(source.includes("globalThis"), name + " must not reference globalThis").toBe(false);
    }
  });

  test("host modules stay agnostic of transcription provider ids", () => {
    const files = ["config.js", "settings.js", "settings-view.js", "settings-model.js", "connection.js", "controller.js", "init.js"];
    for (const name of files) {
      const source = readFileSync(join(root, "src", name), "utf8");
      expect(/(["'])(?:qwen|doubao|mimo)\1/.test(source), name + " hardcodes an ASR provider id").toBe(false);
    }
  });

  test("built bundle avoids globalThis and stays external to OpenCode modules", () => {
    const bundle = readFileSync(join(root, "init.js"), "utf8");
    expect(bundle.includes("globalThis")).toBe(false);
    expect(bundle.length).toBeLessThan(2 * 1024 * 1024);
    expect(bundle.includes('require("@opencode/plugin")')).toBe(true);
    expect(bundle.includes('require("@opencode/ui")')).toBe(true);
  });
});
