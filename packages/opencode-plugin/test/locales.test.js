import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function readCatalog(name) {
  return JSON.parse(readFileSync(join(root, "locales", name), "utf8"));
}

function sourceKeys() {
  const keys = new Set();
  const files = readdirSync(join(root, "src"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(join(root, "src", name), "utf8"));
  for (const source of files) {
    const pattern = /"((?:button|command|toast|failure|settings)\.[A-Za-z0-9_.-]+)"/g;
    let match = pattern.exec(source);
    while (match) {
      keys.add(match[1]);
      match = pattern.exec(source);
    }
  }
  return keys;
}

describe("locales", () => {
  const en = readCatalog("en.json");
  const zh = readCatalog("zh.json");

  test("English and Chinese catalogs have identical non-empty keys", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const [key, value] of Object.entries(en)) {
      expect(value, "empty en value for " + key).toBeTypeOf("string");
      expect(value.length).toBeGreaterThan(0);
      expect(zh[key], "missing zh value for " + key).toBeTypeOf("string");
      expect(zh[key].length).toBeGreaterThan(0);
    }
  });

  test("every literal key in src exists in both catalogs and no key is orphaned", () => {
    const keys = sourceKeys();
    const used = new Set();
    expect(keys.size).toBeGreaterThan(30);
    for (const key of keys) {
      if (key.endsWith(".")) {
        continue;
      }
      if (key.startsWith("failure.") && !key.endsWith(".title") && !key.endsWith(".guidance")) {
        used.add(key + ".title");
        used.add(key + ".guidance");
        expect(en[key + ".title"], "missing en key " + key + ".title").toBeTypeOf("string");
        expect(zh[key + ".title"], "missing zh key " + key + ".title").toBeTypeOf("string");
        expect(en[key + ".guidance"], "missing en key " + key + ".guidance").toBeTypeOf("string");
        expect(zh[key + ".guidance"], "missing zh key " + key + ".guidance").toBeTypeOf("string");
        continue;
      }
      if (!key.startsWith("failure.")) {
        used.add(key);
      }
      expect(en[key], "missing en translation for " + key).toBeTypeOf("string");
      expect(zh[key], "missing zh translation for " + key).toBeTypeOf("string");
    }
    for (const id of ["minimum", "low", "standard", "high", "maximum"]) {
      const key = "settings.audio.quality." + id;
      used.add(key);
      expect(en[key]).toBeTypeOf("string");
      expect(zh[key]).toBeTypeOf("string");
    }
    for (const key of Object.keys(en)) {
      expect(used.has(key), "orphan catalog key " + key).toBe(true);
    }
    for (const key of Object.keys(en)) {
      const vars = (text) =>
        [...String(text).matchAll(/\{\{([^}]+)\}\}/g)].map((match) => match[1]).sort();
      expect(vars(zh[key]), "placeholder mismatch for " + key).toEqual(vars(en[key]));
    }
  });

  test("deprecated keys are removed and placeholders carry examples", () => {
    for (const key of [
      "settings.field.thinking",
      "settings.field.thinking.description",
      "settings.field.serviceBaseUrl",
      "settings.refine.provider.title",
      "settings.refine.provider.description",
      "settings.primary.title",
      "button.processing",
      "toast.noSpeech",
    ]) {
      expect(en).not.toHaveProperty(key);
      expect(zh).not.toHaveProperty(key);
    }
    expect(en["settings.context.placeholder"]).toContain("\nExample:");
    expect(zh["settings.context.placeholder"]).toContain("\n示例：");
    expect(en["settings.refine.instructions.placeholder"]).toContain("\nExample:");
    expect(zh["settings.refine.instructions.placeholder"]).toContain("\n示例：");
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
