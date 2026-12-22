import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

describe("locales", () => {
  test("English and Chinese catalogs have the same keys", () => {
    const en = JSON.parse(readFileSync(join(root, "locales/en.json"), "utf8"));
    const zh = JSON.parse(readFileSync(join(root, "locales/zh.json"), "utf8"));
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    const required = [
      "button.dictate",
      "button.stop",
      "button.transcribing",
      "button.refining",
      "command.toggle",
      "command.cancel",
      "toast.failed",
      "toast.copied",
      "toast.copied.description",
      "toast.busy",
      "toast.noSpeech",
      "toast.notConfigured",
      "toast.openSettings",
      "failure.noText.title",
      "failure.noText.guidance",
      "failure.configuration.title",
      "failure.authentication.title",
      "failure.network.title",
      "failure.timeout.title",
      "failure.recording.title",
      "failure.unknown.title",
      "settings.title",
      "settings.context.title",
      "settings.audio.quality.title",
      "settings.audio.minDuration.title",
    ];
    for (const key of required) {
      expect(en[key], "missing en key " + key).toBeTypeOf("string");
      expect(zh[key], "missing zh key " + key).toBeTypeOf("string");
    }
  });

  test("literal translation keys in src exist in both catalogs", () => {
    const en = JSON.parse(readFileSync(join(root, "locales/en.json"), "utf8"));
    const zh = JSON.parse(readFileSync(join(root, "locales/zh.json"), "utf8"));
    const files = readdirSync(join(root, "src"))
      .filter((name) => name.endsWith(".js"))
      .map((name) => readFileSync(join(root, "src", name), "utf8"));
    const keys = new Set();
    for (const source of files) {
      const pattern = /\.T\("([^"]+)"/g;
      let match = pattern.exec(source);
      while (match) {
        keys.add(match[1]);
        match = pattern.exec(source);
      }
    }
    for (const key of keys) {
      if (key.endsWith(".")) {
        continue;
      }
      expect(en[key], "missing en translation for " + key).toBeTypeOf("string");
      expect(zh[key], "missing zh translation for " + key).toBeTypeOf("string");
    }
    expect(keys.size).toBeGreaterThan(10);
  });

  test("plugin manifest declares only the intended capabilities and stores", () => {
    const manifest = readFileSync(join(root, "plugin.toml"), "utf8");
    expect(manifest).toContain('id = "toas"');
    expect(manifest).toContain('contract = "1.22"');
    expect(manifest).toContain('capabilities = ["microphone", "network", "secrets"]');
    expect(manifest).not.toContain('"process"');
    expect(manifest).not.toContain("os =");
    for (const name of [
      "processing-config",
      "context",
      "audio-quality",
      "minimum-recording-duration",
    ]) {
      expect(manifest).toContain('name = "' + name + '"');
    }
  });
});