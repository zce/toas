import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import { SecretStore } from "../src/secrets.js";
import { createSettingsPage } from "../src/settings.js";
import { createSignal, flushMicrotasks } from "./helpers.js";

function createEditor(initial = "") {
  let text = String(initial ?? "");
  let focused = false;
  const changed = createSignal();
  const focusChanged = createSignal();
  const submitted = createSignal();
  return {
    Changed: changed,
    FocusChanged: focusChanged,
    Submitted: submitted,
    KeyPressed: createSignal(),
    Text: () => text,
    SetText: (value) => {
      text = String(value ?? "");
      changed.Fire(text);
    },
    Version: () => 0,
    Focus: () => {
      if (!focused) {
        focused = true;
        focusChanged.Fire(true);
      }
    },
    Blur: () => {
      if (focused) {
        focused = false;
        focusChanged.Fire(false);
      }
    },
    SelectAll: () => {},
    Focused: () => focused,
    Selection: () => ({ start: 0, stop: 0 }),
    SetSelection: () => {},
    SelectionUtf16: () => ({ start: 0, stop: 0 }),
    SetSelectionUtf16: () => true,
    Insert: (value) => {
      text += value;
      changed.Fire(text);
    },
    Undo: () => {},
    Redo: () => {},
  };
}

function createValueStore(initial) {
  let value = initial;
  let version = 0;
  const changed = createSignal();
  return {
    Get: () => value,
    Set: (next) => {
      value = next;
      version += 1;
      changed.Fire(next);
    },
    Version: () => version,
    Changed: changed,
  };
}

function createUi() {
  return {
    col: (props, children = []) => ({ kind: "col", props, children }),
    row: (props, children = []) => ({ kind: "row", props, children }),
    box: (props, children = []) => ({ kind: "box", props, children }),
    text: (content, props) => ({ kind: "text", content, props }),
    icon: (name, props) => ({ kind: "icon", name, props }),
    button: (props) => ({ kind: "button", props }),
    iconButton: (props) => ({ kind: "iconButton", props }),
    switch: (props) => ({ kind: "switch", props }),
    field: (props) => ({ kind: "field", props }),
    select: (props) => ({ kind: "select", props }),
    loader: (props) => ({ kind: "loader", props }),
    settingsRow: (props, control) => ({ kind: "settingsRow", props, control }),
    settingsList: (props, rows) => ({ kind: "settingsList", props, rows }),
  };
}

function walk(node, visit) {
  if (!node || typeof node !== "object") {
    return;
  }
  visit(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walk(child, visit);
    }
  }
  if (node.control) {
    walk(node.control, visit);
  }
  if (Array.isArray(node.rows)) {
    for (const row of node.rows) {
      walk(row, visit);
    }
  }
}

function findByKey(root, key) {
  let found = null;
  walk(root, (node) => {
    if (node.props && node.props.key === key) {
      found = node;
    }
  });
  return found;
}

function findRow(root, id) {
  let found = null;
  walk(root, (node) => {
    if (node.kind === "settingsRow" && node.props && node.props.id === id) {
      found = node;
    }
  });
  return found;
}

function collectText(node) {
  const parts = [];
  walk(node, (item) => {
    if (item.kind === "text" && typeof item.content === "string") {
      parts.push(item.content);
    }
  });
  return parts.join(" ");
}

function createFakeSecrets(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    Available: () => true,
    GetAsync: async (key) => (map.has(key) ? map.get(key) : null),
    SetAsync: async (key, value) => {
      map.set(key, value);
      return true;
    },
    DeleteAsync: async (key) => map.delete(key),
  };
}

async function createPage(initialSecrets = { "providers.qwen.key": "stored-key" }) {
  const configStore = createValueStore({});
  const contextStore = createValueStore("");
  const audioQualityStore = createValueStore("standard");
  const minDurationStore = createValueStore(600);
  const changed = createSignal();
  const errors = [];
  const fakeSecrets = createFakeSecrets(initialSecrets);
  const secretStore = new SecretStore({ secrets: fakeSecrets, providers });
  const editors = [];
  const ui = createUi();
  const menu = {
    calls: [],
    nextPick: null,
    async OpenAsync(spec) {
      this.calls.push(spec);
      return this.nextPick;
    },
  };
  const page = createSettingsPage({
    ui,
    ctx: {
      CreateEditor: (initial) => {
        const editor = createEditor(initial);
        editors.push(editor);
        return editor;
      },
    },
    i18n: {
      T: (key, args) => {
        if (!args) {
          return key;
        }
        const values = Object.entries(args)
          .map(([name, value]) => name + "=" + value)
          .join(",");
        return key + "(" + values + ")";
      },
      Locale: () => ({ id: "en" }),
      Has: () => true,
    },
    providers,
    stores: {
      configStore,
      contextStore,
      audioQualityStore,
      minDurationStore,
    },
    secretStore,
    changed,
    toast: {
      Error(title, description) {
        errors.push({ title, description });
      },
    },
    menu,
  });
  await flushMicrotasks(12);
  const spec = page.spec();
  const view = { Memo: (_key, _version, build) => build() };
  const render = () => spec.render(view, {});
  return {
    page,
    spec,
    render,
    configStore,
    contextStore,
    audioQualityStore,
    minDurationStore,
    changed,
    secretStore,
    fakeSecrets,
    errors,
    ui,
    menu,
  };
}

async function pickOption(h, root, rowId, value) {
  h.menu.nextPick = value;
  const control = findRow(root, rowId).control;
  expect(control.props.onPress).toBeTypeOf("function");
  await control.props.onPress();
  await flushMicrotasks();
  h.menu.nextPick = null;
}

describe("settings page", () => {
  test("renders configured defaults and hydrated secrets", async () => {
    const h = await createPage();
    const root = h.render();
    expect(root.kind).toBe("col");
    expect(h.spec.id).toBe("toas");
    expect(h.spec.icon).toBe("mic");
    expect(h.spec.entries.length).toBeGreaterThan(8);

    const providerRow = findRow(root, "toas-primary-provider");
    expect(providerRow.control.props.role).toBe("button");
    expect(collectText(providerRow.control)).toContain("Qwen");
    await providerRow.control.props.onPress();
    const providerMenu = h.menu.calls.at(-1);
    expect(providerMenu.align).toBe("end");
    expect(providerMenu.anchorKey).toBe("toas-primary-provider-select");
    expect(providerMenu.items.map((item) => item.id)).toEqual(["qwen", "doubao", "mimo"]);
    expect(providerMenu.items.find((item) => item.id === "qwen").checked).toBe(true);

    const modelRow = findRow(root, "toas-primary-model");
    expect(modelRow.control.props.editor.Text()).toBe("qwen-audio-3.1-asr-flash");
    const endpointRow = findRow(root, "toas-primary-endpoint");
    expect(endpointRow.control.props.editor.Text()).toBe(
      "https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation"
    );
    const keyRow = findRow(root, "toas-primary-key");
    expect(keyRow.control.props.secure).toBe(true);
    expect(keyRow.control.props.editor.Text()).toBe("stored-key");
    expect(keyRow.props.description).toBe("settings.secret.stored");

    expect(findRow(root, "toas-refine-enabled").control.props.checked).toBe(false);
    expect(findByKey(root, "setting-toas-refine-instructions")).toBeNull();
    expect(collectText(findRow(root, "toas-audio-quality").control)).toContain(
      "settings.audio.quality.standard"
    );
    expect(findRow(root, "toas-min-duration").control.props.editor.Text()).toBe("600");
    expect(findRow(root, "toas-min-duration").control.props.mono).toBeUndefined();
    const contextRow = findByKey(root, "setting-toas-context");
    const contextField = findByKey(root, "toas-context-field");
    expect(contextRow).not.toBeNull();
    expect(contextField.props.w).toBe("full");
    expect(contextField.props.editor.Text()).toBe("");
    expect(findByKey(root, "toas-primary-callout")).toBeNull();
  });

  test("switches providers and edits selection, refine, context, and audio settings", async () => {
    const h = await createPage();
    let root = h.render();

    await pickOption(h, root, "toas-primary-provider", "mimo");
    expect(h.configStore.Get().primary.provider).toBe("mimo");
    root = h.render();
    expect(findRow(root, "toas-primary-model").control.props.editor.Text()).toBe(
      "mimo-v2.5-asr"
    );
    expect(findRow(root, "toas-primary-language").control.props.editor.Text()).toBe("auto");
    expect(findRow(root, "toas-primary-endpoint").control.props.editor.Text()).toBe(
      "https://api.xiaomimimo.com/v1"
    );

    await pickOption(h, root, "toas-primary-provider", "qwen");
    root = h.render();
    expect(h.configStore.Get().primary.provider).toBe("qwen");
    expect(findRow(root, "toas-primary-model").control.props.editor.Text()).toBe(
      "qwen-audio-3.1-asr-flash"
    );

    findRow(root, "toas-refine-enabled").control.props.onChange({ checked: true });
    expect(h.configStore.Get().refine.enabled).toBe(true);
    root = h.render();
    expect(findByKey(root, "setting-toas-refine-instructions")).not.toBeNull();
    const instructionsField = findByKey(root, "toas-refine-instructions-field");
    expect(instructionsField.props.w).toBe("full");
    const instructionsEditor = instructionsField.props.editor;
    instructionsEditor.Focus();
    instructionsEditor.SetText("custom instructions");
    expect(h.configStore.Get().refine.instructions).toBe("custom instructions");
    instructionsEditor.Blur();

    await pickOption(h, root, "toas-refine-on-error", "abort");
    expect(h.configStore.Get().refine.onError).toBe("abort");
    root = h.render();
    expect(findByKey(root, "toas-refine-callout")).not.toBeNull();

    const contextEditor = findByKey(root, "toas-context-field").props.editor;
    contextEditor.Focus();
    contextEditor.SetText("Glossary");
    expect(h.contextStore.Get()).toBe("Glossary");
    contextEditor.Blur();

    await pickOption(h, root, "toas-audio-quality", "high");
    expect(h.audioQualityStore.Get()).toBe("high");

    const minEditor = findRow(root, "toas-min-duration").control.props.editor;
    minEditor.Focus();
    minEditor.SetText("800");
    expect(h.minDurationStore.Get()).toBe(800);
    minEditor.SetText("5000");
    expect(h.minDurationStore.Get()).toBe(800);
    minEditor.Blur();
    expect(h.minDurationStore.Get()).toBe(2000);
    expect(minEditor.Text()).toBe("2000");
  });

  test("saves API keys only through encoded Secrets keys", async () => {
    const h = await createPage();
    let root = h.render();
    const editor = findRow(root, "toas-primary-key").control.props.editor;
    editor.Focus();
    editor.SetText("sk-new");
    editor.Blur();
    await flushMicrotasks(12);
    expect(h.fakeSecrets.map.get("providers.qwen.key")).toBe("sk-new");
    expect(h.secretStore.snapshot()).toEqual({ "providers/qwen/key": "sk-new" });
    expect(JSON.stringify(h.configStore.Get())).not.toContain("sk-new");
    root = h.render();
    expect(findRow(root, "toas-primary-key").props.description).toBe("settings.secret.stored");

    editor.Focus();
    editor.SetText("");
    editor.Blur();
    await flushMicrotasks(12);
    expect(h.fakeSecrets.map.has("providers.qwen.key")).toBe(false);
    expect(h.secretStore.has("qwen", "key")).toBe(false);
    root = h.render();
    expect(findRow(root, "toas-primary-key").props.description).toBe(
      "settings.secret.missingRequired"
    );
    expect(findByKey(root, "toas-primary-callout")).not.toBeNull();
  });

  test("localizes validation callouts and marks invalid fields", async () => {
    const h = await createPage({});
    let root = h.render();

    const calloutNode = findByKey(root, "toas-primary-callout");
    expect(calloutNode).not.toBeNull();
    expect(calloutNode.props.fill).toBe("status-warning-bg");
    const calloutCopy = collectText(calloutNode);
    expect(calloutCopy).toContain("settings.primary.issues");
    expect(calloutCopy).toContain("settings.issues.required");
    expect(calloutCopy).toContain("provider=Qwen");
    expect(calloutCopy).toContain("field=settings.field.apiKey");
    expect(calloutCopy).not.toContain("Qwen API key is required");

    const keyRow = findRow(root, "toas-primary-key");
    expect(keyRow.control.props.invalid).toBe(true);
    expect(keyRow.props.description).toBe("settings.secret.missingRequired");

    const endpointEditor = findRow(root, "toas-primary-endpoint").control.props.editor;
    endpointEditor.Focus();
    endpointEditor.SetText("http://insecure.test");
    endpointEditor.Blur();
    root = h.render();
    expect(collectText(findByKey(root, "toas-primary-callout"))).toContain(
      "settings.issues.endpointInvalid"
    );
    expect(findRow(root, "toas-primary-endpoint").control.props.invalid).toBe(true);

    const keyEditor = findRow(root, "toas-primary-key").control.props.editor;
    keyEditor.Focus();
    keyEditor.SetText("sk-test");
    keyEditor.Blur();
    await flushMicrotasks(12);
    root = h.render();
    expect(findRow(root, "toas-primary-key").control.props.invalid).toBeUndefined();
    expect(collectText(findByKey(root, "toas-primary-callout"))).toContain(
      "settings.issues.endpointInvalid"
    );

    endpointEditor.Focus();
    endpointEditor.SetText("");
    endpointEditor.Blur();
    root = h.render();
    expect(findByKey(root, "toas-primary-callout")).toBeNull();
  });
});