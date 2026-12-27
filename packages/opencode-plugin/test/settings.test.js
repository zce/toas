import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import { SecretStore } from "../src/secrets.js";
import { createSettingsPage } from "../src/settings.js";
import { contextUsageKey } from "../src/settings-model.js";
import { createSignal, deferred, flushMicrotasks, jsonBytes, waitFor } from "./helpers.js";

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

function rowIds(root, sectionKey) {
  const ids = [];
  walk(findByKey(root, sectionKey), (node) => {
    if (node.kind === "settingsRow" && node.props?.id) {
      ids.push(node.props.id);
    }
  });
  return ids;
}

function keyOrder(root) {
  const keys = [];
  walk(root, (node) => {
    if (node.props?.key) {
      keys.push(node.props.key);
    }
    if (node.kind === "settingsRow" && node.props?.id) {
      keys.push(node.props.id);
    }
  });
  return keys;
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

function createConnectionTransport(responder) {
  const calls = [];
  return {
    calls,
    async send(request, signal, timeoutMs) {
      calls.push({ request, signal, timeoutMs });
      return await responder(request, signal, timeoutMs);
    },
  };
}

async function createPage({
  config = {},
  initialSecrets = { "providers.qwen.key": "stored-key" },
  transport = null,
  secrets = null,
} = {}) {
  const configStore = createValueStore(config);
  const contextStore = createValueStore("");
  const audioQualityStore = createValueStore("standard");
  const minDurationStore = createValueStore(600);
  const changed = createSignal();
  const errors = [];
  const fakeSecrets = secrets ?? createFakeSecrets(initialSecrets);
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
  const connectionTransport =
    transport ??
    {
      calls: [],
      async send() {
        throw new Error("Unexpected connection test");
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
    transport: connectionTransport,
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
    transport: connectionTransport,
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

describe("context usage copy", () => {
  test("derives Context status from resolved capabilities", () => {
    expect(
      contextUsageKey({ primaryUsesContext: true, refineEnabled: true, refineUsesContext: true })
    ).toBe("settings.context.usage.both");
    expect(
      contextUsageKey({ primaryUsesContext: true, refineEnabled: false, refineUsesContext: false })
    ).toBe("settings.context.usage.transcription");
    expect(
      contextUsageKey({ primaryUsesContext: false, refineEnabled: true, refineUsesContext: true })
    ).toBe("settings.context.usage.refineOnly");
    expect(
      contextUsageKey({ primaryUsesContext: false, refineEnabled: false, refineUsesContext: false })
    ).toBe("settings.context.usage.none");
    expect(
      contextUsageKey({ primaryUsesContext: false, refineEnabled: true, refineUsesContext: false })
    ).toBe("settings.context.usage.noneProviders");
  });
});

describe("settings page", () => {
  test("renders sections in order with configured defaults and hydrated secrets", async () => {
    const h = await createPage();
    const root = h.render();
    expect(root.props.key).toBe("toas-settings");
    expect(root.children.map((node) => node.props.key)).toEqual([
      "toas-transcription-section",
      "toas-context-section",
      "toas-refine-section",
      "toas-recording-section",
    ]);
    expect(h.spec.id).toBe("toas");
    expect(h.spec.icon).toBe("mic");
    expect(h.spec.entries.length).toBeGreaterThan(12);
    expect(h.spec.entries.map((entry) => entry.id)).toContain("toas-transcription-connection");

    expect(rowIds(root, "toas-transcription-section")).toEqual([
      "toas-transcription-provider",
      "toas-transcription-key",
      "toas-transcription-model",
      "toas-transcription-endpoint",
      "toas-transcription-connection",
    ]);

    const providerRow = findRow(root, "toas-transcription-provider");
    expect(providerRow.control.props.role).toBe("button");
    expect(collectText(providerRow.control)).toContain("Qwen");
    await providerRow.control.props.onPress();
    const providerMenu = h.menu.calls.at(-1);
    expect(providerMenu.align).toBe("end");
    expect(providerMenu.anchorKey).toBe("toas-transcription-provider-select");
    expect(providerMenu.items.map((item) => item.id)).toEqual(["qwen", "doubao", "mimo"]);
    expect(providerMenu.items.find((item) => item.id === "qwen").checked).toBe(true);

    expect(findRow(root, "toas-transcription-model").control.props.editor.Text()).toBe(
      "qwen-audio-3.1-asr-flash"
    );
    const endpointRow = findRow(root, "toas-transcription-endpoint");
    expect(endpointRow.props.description).toBe("settings.field.endpoint.description");
    expect(endpointRow.control.props.editor.Text()).toBe(
      "https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation"
    );
    const keyRow = findRow(root, "toas-transcription-key");
    expect(keyRow.control.props.secure).toBe(true);
    expect(keyRow.control.props.editor.Text()).toBe("stored-key");
    expect(keyRow.props.description).toBe("settings.secret.stored");

    const connectionRow = findRow(root, "toas-transcription-connection");
    expect(connectionRow.props.description).toBe("settings.connection.description");
    expect(connectionRow.control.props.text).toBe("settings.connection.test");

    expect(findRow(root, "toas-refine-enabled").control.props.checked).toBe(false);
    expect(findRow(root, "toas-refine-base-url")).toBeNull();
    expect(findRow(root, "toas-refine-instructions")).toBeNull();
    expect(findRow(root, "toas-refine-connection")).toBeNull();

    expect(collectText(findByKey(root, "toas-context-list"))).toBe(
      "settings.context.usage.transcription"
    );
    const contextField = findByKey(root, "toas-context-field");
    expect(contextField.props.multiline).toBe(true);
    expect(contextField.props.w).toBe("full");
    expect(contextField.props.minH).toBeGreaterThanOrEqual(180);
    expect(contextField.props.placeholder).toBe("settings.context.placeholder");
    expect(contextField.props.editor.Text()).toBe("");

    expect(collectText(findRow(root, "toas-audio-quality").control)).toContain(
      "settings.audio.quality.standard"
    );
    expect(findRow(root, "toas-min-duration").control.props.editor.Text()).toBe("600");
    expect(findByKey(root, "toas-transcription-callout")).toBeNull();
  });

  test("switches transcription providers with manifest fields and Context usage", async () => {
    const h = await createPage();
    let root = h.render();
    await pickOption(h, root, "toas-transcription-provider", "mimo");
    expect(h.configStore.Get().transcription.provider).toBe("mimo");
    expect(h.configStore.Get().transcription.providers.mimo).toEqual({
      model: "mimo-v2.5-asr",
      language: "auto",
    });

    root = h.render();
    expect(rowIds(root, "toas-transcription-section")).toEqual([
      "toas-transcription-provider",
      "toas-transcription-key",
      "toas-transcription-model",
      "toas-transcription-language",
      "toas-transcription-endpoint",
      "toas-transcription-connection",
    ]);
    expect(findRow(root, "toas-transcription-model").control.props.editor.Text()).toBe(
      "mimo-v2.5-asr"
    );
    expect(findRow(root, "toas-transcription-language").control.props.editor.Text()).toBe("auto");
    expect(findRow(root, "toas-transcription-endpoint").control.props.editor.Text()).toBe(
      "https://api.xiaomimimo.com/v1"
    );
    expect(collectText(findByKey(root, "toas-context-list"))).toBe(
      "settings.context.usage.none"
    );

    const modelEditor = findRow(root, "toas-transcription-model").control.props.editor;
    const languageEditor = findRow(root, "toas-transcription-language").control.props.editor;
    const endpointEditor = findRow(root, "toas-transcription-endpoint").control.props.editor;
    modelEditor.Focus();
    modelEditor.SetText("custom-mimo");
    modelEditor.Blur();
    languageEditor.Focus();
    languageEditor.SetText("zh");
    languageEditor.Blur();
    endpointEditor.Focus();
    endpointEditor.SetText("https://custom.mimo.test/v1");
    endpointEditor.Blur();
    expect(h.configStore.Get().transcription.providers.mimo).toEqual({
      model: "custom-mimo",
      language: "zh",
      endpoint: "https://custom.mimo.test/v1",
    });

    await pickOption(h, root, "toas-transcription-provider", "qwen");
    root = h.render();
    expect(findRow(root, "toas-transcription-model").control.props.editor.Text()).toBe(
      "qwen-audio-3.1-asr-flash"
    );
    expect(collectText(findByKey(root, "toas-context-list"))).toBe(
      "settings.context.usage.transcription"
    );
    await pickOption(h, root, "toas-transcription-provider", "mimo");
    root = h.render();
    expect(findRow(root, "toas-transcription-model").control.props.editor.Text()).toBe(
      "custom-mimo"
    );
    expect(findRow(root, "toas-transcription-language").control.props.editor.Text()).toBe("zh");
    expect(findRow(root, "toas-transcription-endpoint").control.props.editor.Text()).toBe(
      "https://custom.mimo.test/v1"
    );
  });

  test("edits Refine fields with Issues, Reasoning, and fallback policy", async () => {
    const h = await createPage();
    let root = h.render();
    findRow(root, "toas-refine-enabled").control.props.onChange({ checked: true });
    expect(h.configStore.Get().refine.enabled).toBe(true);

    root = h.render();
    expect(rowIds(root, "toas-refine-section")).toEqual([
      "toas-refine-enabled",
      "toas-refine-base-url",
      "toas-refine-key",
      "toas-refine-model",
      "toas-refine-connection",
      "toas-refine-reasoning",
      "toas-refine-on-error",
    ]);
    const instructionsField = findByKey(root, "toas-refine-instructions-field");
    expect(instructionsField).not.toBeNull();
    expect(instructionsField.props.multiline).toBe(true);
    expect(instructionsField.props.minH).toBeGreaterThanOrEqual(220);
    expect(instructionsField.props.placeholder).toBe("settings.refine.instructions.placeholder");
    const keys = keyOrder(root);
    expect(keys.indexOf("toas-refine-model")).toBeLessThan(
      keys.indexOf("setting-toas-refine-instructions")
    );
    expect(keys.indexOf("setting-toas-refine-instructions")).toBeLessThan(
      keys.indexOf("toas-refine-reasoning")
    );
    expect(findRow(root, "toas-refine-reasoning").props.description).toBe(
      "settings.field.reasoning.description"
    );
    expect(collectText(findByKey(root, "toas-context-list"))).toBe(
      "settings.context.usage.both"
    );

    expect(findRow(root, "toas-refine-base-url").props.title).toBe("settings.field.baseUrl");
    const baseUrlEditor = findRow(root, "toas-refine-base-url").control.props.editor;
    const modelEditor = findRow(root, "toas-refine-model").control.props.editor;
    const instructionsEditor = instructionsField.props.editor;
    baseUrlEditor.Focus();
    baseUrlEditor.SetText("https://refine.test/v1");
    baseUrlEditor.Blur();
    modelEditor.Focus();
    modelEditor.SetText("custom-model");
    modelEditor.Blur();
    instructionsEditor.Focus();
    instructionsEditor.SetText("custom instructions");
    instructionsEditor.Blur();
    expect(h.configStore.Get().refine).toMatchObject({
      baseUrl: "https://refine.test/v1",
      model: "custom-model",
      instructions: "custom instructions",
    });

    root = h.render();
    const reasoningControl = findRow(root, "toas-refine-reasoning").control;
    h.menu.nextPick = null;
    await reasoningControl.props.onPress();
    const reasoningMenu = h.menu.calls.at(-1);
    expect(reasoningMenu.items.map((item) => item.title)).toEqual([
      "settings.choice.default",
      "settings.choice.off",
    ]);
    await pickOption(h, root, "toas-refine-reasoning", "none");
    expect(h.configStore.Get().refine.reasoningEffort).toBe("none");

    await pickOption(h, root, "toas-refine-on-error", "abort");
    expect(h.configStore.Get().refine.onError).toBe("abort");

    root = h.render();
    const callout = findByKey(root, "toas-refine-callout");
    expect(callout).not.toBeNull();
    expect(callout.props.fill).toBe("status-danger-bg");
    expect(collectText(callout)).toContain("settings.refine.issues");
    expect(collectText(callout)).toContain("settings.issues.required");
    expect(collectText(callout)).toContain("provider=OpenAI-compatible");
    expect(collectText(callout)).toContain("field=settings.field.apiKey");
    expect(findRow(root, "toas-refine-key").props.description).toBe(
      "settings.secret.missingRequired"
    );
    expect(findRow(root, "toas-refine-key").control.props.invalid).toBe(true);

    const refineKeyEditor = findRow(root, "toas-refine-key").control.props.editor;
    refineKeyEditor.Focus();
    refineKeyEditor.SetText("sk-refine");
    refineKeyEditor.Blur();
    await flushMicrotasks(12);
    expect(h.fakeSecrets.map.get("providers.openai-compatible.key")).toBe("sk-refine");
    expect(h.secretStore.snapshot()).toEqual({
      "providers/qwen/key": "stored-key",
      "providers/openai-compatible/key": "sk-refine",
    });
    expect(JSON.stringify(h.configStore.Get())).not.toContain("sk-refine");
    root = h.render();
    expect(findByKey(root, "toas-refine-callout")).toBeNull();
    expect(findRow(root, "toas-refine-key").props.description).toBe("settings.secret.stored");

    baseUrlEditor.Focus();
    baseUrlEditor.SetText("ftp://bad");
    baseUrlEditor.Blur();
    root = h.render();
    expect(findRow(root, "toas-refine-base-url").control.props.invalid).toBe(true);
    expect(collectText(findByKey(root, "toas-refine-callout"))).toContain(
      "settings.issues.invalid"
    );
    expect(collectText(findByKey(root, "toas-refine-callout"))).toContain(
      "field=settings.field.baseUrl"
    );
    baseUrlEditor.Focus();
    baseUrlEditor.SetText("https://refine.test/v1");
    baseUrlEditor.Blur();
    root = h.render();
    expect(findByKey(root, "toas-refine-callout")).toBeNull();
  });

  test("saves API keys only through encoded Secrets keys and updates validation", async () => {
    const h = await createPage();
    let root = h.render();
    const editor = findRow(root, "toas-transcription-key").control.props.editor;
    editor.Focus();
    editor.SetText("sk-new");
    editor.Blur();
    await flushMicrotasks(12);
    expect(h.fakeSecrets.map.get("providers.qwen.key")).toBe("sk-new");
    expect(h.secretStore.snapshot()).toEqual({ "providers/qwen/key": "sk-new" });
    expect(JSON.stringify(h.configStore.Get())).not.toContain("sk-new");
    root = h.render();
    expect(findRow(root, "toas-transcription-key").props.description).toBe(
      "settings.secret.stored"
    );

    editor.Focus();
    editor.SetText("");
    editor.Blur();
    await flushMicrotasks(12);
    expect(h.fakeSecrets.map.has("providers.qwen.key")).toBe(false);
    expect(h.secretStore.has("qwen", "key")).toBe(false);
    root = h.render();
    const keyRow = findRow(root, "toas-transcription-key");
    expect(keyRow.props.description).toBe("settings.secret.missingRequired");
    expect(keyRow.control.props.invalid).toBe(true);
    expect(findByKey(root, "toas-transcription-callout")).not.toBeNull();
  });

  test("edits Context and recording settings", async () => {
    const h = await createPage();
    let root = h.render();
    const contextEditor = findByKey(root, "toas-context-field").props.editor;
    contextEditor.Focus();
    contextEditor.SetText("Glossary");
    expect(h.contextStore.Get()).toBe("Glossary");
    contextEditor.Blur();
    h.contextStore.Set("External");
    root = h.render();
    expect(findByKey(root, "toas-context-field").props.editor.Text()).toBe("External");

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

  test("runs Connection tests with busy, success, and reset states", async () => {
    const gate = deferred();
    const transport = createConnectionTransport(async () => await gate.promise);
    const h = await createPage({ transport });
    let root = h.render();
    const button = findRow(root, "toas-transcription-connection").control;
    button.props.onPress();
    await flushMicrotasks();
    root = h.render();
    const busyRow = findRow(root, "toas-transcription-connection");
    expect(busyRow.props.description).toBe("settings.connection.testing");
    expect(busyRow.control.props.loading).toBe(true);
    expect(busyRow.control.props.disabled).toBe(true);
    button.props.onPress();
    await flushMicrotasks();
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0].timeoutMs).toBe(10000);

    gate.resolve({
      status: 200,
      headers: { "content-type": "application/json" },
      body: jsonBytes({ output: { text: "ok" } }),
    });
    await waitFor(
      () =>
        findRow(h.render(), "toas-transcription-connection").props.description ===
        "settings.connection.success"
    );
    root = h.render();
    expect(findRow(root, "toas-transcription-connection").control.props.loading).toBe(false);

    findRow(root, "toas-refine-enabled").control.props.onChange({ checked: true });
    root = h.render();
    expect(findRow(root, "toas-transcription-connection").props.description).toBe(
      "settings.connection.success"
    );

    const refineModelEditor = findRow(root, "toas-refine-model").control.props.editor;
    refineModelEditor.Focus();
    refineModelEditor.SetText("custom-model");
    refineModelEditor.Blur();
    root = h.render();
    expect(h.configStore.Get().refine.model).toBe("custom-model");
    expect(findRow(root, "toas-transcription-connection").props.description).toBe(
      "settings.connection.success"
    );

    const endpointEditor = findRow(root, "toas-transcription-endpoint").control.props.editor;
    endpointEditor.Focus();
    endpointEditor.SetText("https://custom.qwen.test/asr");
    endpointEditor.Blur();
    root = h.render();
    expect(findRow(root, "toas-transcription-connection").props.description).toBe(
      "settings.connection.description"
    );
  });

  test("shows localized failure copy for a failed Connection test", async () => {
    const transport = createConnectionTransport(() => ({
      status: 401,
      headers: { "content-type": "application/json" },
      body: jsonBytes({ error: { message: "bad key" } }),
    }));
    const h = await createPage({ transport });
    const root = h.render();
    findRow(root, "toas-transcription-connection").control.props.onPress();
    await waitFor(() =>
      findRow(h.render(), "toas-transcription-connection").props.description.includes(
        "failure.authentication.title"
      )
    );
    const description = findRow(h.render(), "toas-transcription-connection").props.description;
    expect(description).toBe(
      "failure.authentication.title — failure.authentication.guidance"
    );
  });

  test("flushes a pending API key save before testing the connection", async () => {
    const transport = createConnectionTransport(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: jsonBytes({ output: { text: "ok" } }),
    }));
    const h = await createPage({ initialSecrets: {}, transport });
    const root = h.render();
    const keyEditor = findRow(root, "toas-transcription-key").control.props.editor;
    keyEditor.Focus();
    keyEditor.SetText("sk-typed");
    findRow(root, "toas-transcription-connection").control.props.onPress();
    await waitFor(
      () =>
        findRow(h.render(), "toas-transcription-connection").props.description ===
        "settings.connection.success"
    );
    expect(h.fakeSecrets.map.get("providers.qwen.key")).toBe("sk-typed");
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0].request.headers.Authorization).toBe("Bearer sk-typed");
  });

  test("marks invalid endpoints with localized issue copy", async () => {
    const h = await createPage();
    let root = h.render();
    const endpointEditor = findRow(root, "toas-transcription-endpoint").control.props.editor;
    endpointEditor.Focus();
    endpointEditor.SetText("http://insecure.test");
    endpointEditor.Blur();
    root = h.render();
    const callout = findByKey(root, "toas-transcription-callout");
    expect(callout).not.toBeNull();
    expect(collectText(callout)).toContain("settings.transcription.issues");
    expect(collectText(callout)).toContain("settings.issues.endpointInvalid");
    expect(collectText(callout)).toContain("provider=Qwen");
    expect(findRow(root, "toas-transcription-endpoint").control.props.invalid).toBe(true);
  });

  test("waits for initial secret loading before testing the connection", async () => {
    const gate = deferred();
    const secrets = {
      Available: () => true,
      GetAsync: async (key) =>
        key === "providers.qwen.key" ? await gate.promise : null,
      SetAsync: async () => true,
      DeleteAsync: async () => true,
    };
    const transport = createConnectionTransport(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: jsonBytes({ output: { text: "ok" } }),
    }));
    const h = await createPage({ secrets, transport });
    const root = h.render();
    findRow(root, "toas-transcription-connection").control.props.onPress();
    await flushMicrotasks(12);
    expect(transport.calls.length).toBe(0);
    gate.resolve("sk-stored");
    await waitFor(
      () =>
        findRow(h.render(), "toas-transcription-connection").props.description ===
        "settings.connection.success"
    );
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0].request.headers.Authorization).toBe("Bearer sk-stored");
  });

  test("does not overwrite an edited API key when initial loading finishes late", async () => {
    const gate = deferred();
    const map = new Map([["providers.qwen.key", "sk-old"]]);
    const secrets = {
      Available: () => true,
      GetAsync: async (key) =>
        key === "providers.qwen.key" ? await gate.promise : null,
      SetAsync: async (key, value) => {
        map.set(key, value);
        return true;
      },
      DeleteAsync: async (key) => map.delete(key),
    };
    const h = await createPage({ secrets });
    let root = h.render();
    const editor = findRow(root, "toas-transcription-key").control.props.editor;
    editor.Focus();
    editor.SetText("sk-new");
    editor.Blur();
    await flushMicrotasks(12);
    expect(map.get("providers.qwen.key")).toBe("sk-new");
    gate.resolve("sk-old");
    await flushMicrotasks(12);
    root = h.render();
    expect(findRow(root, "toas-transcription-key").control.props.editor.Text()).toBe("sk-new");
    expect(h.secretStore.snapshot()).toEqual({ "providers/qwen/key": "sk-new" });
  });

  test("aborts in-flight Connection tests on edit and ignores stale results", async () => {
    const gate = deferred();
    let sends = 0;
    const transport = createConnectionTransport(async (request, signal) => {
      sends += 1;
      if (sends === 1) {
        return await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("Request was cancelled");
            error.category = "cancelled";
            reject(error);
          });
        });
      }
      return await gate.promise;
    });
    const h = await createPage({ transport });
    let root = h.render();
    findRow(root, "toas-transcription-connection").control.props.onPress();
    await waitFor(() => transport.calls.length === 1);
    const firstSignal = transport.calls[0].signal;
    expect(firstSignal.aborted).toBe(false);
    const endpointEditor = findRow(root, "toas-transcription-endpoint").control.props.editor;
    endpointEditor.Focus();
    endpointEditor.SetText("https://custom.qwen.test/asr");
    endpointEditor.Blur();
    expect(firstSignal.aborted).toBe(true);
    await flushMicrotasks(12);
    root = h.render();
    expect(findRow(root, "toas-transcription-connection").props.description).toBe(
      "settings.connection.description"
    );

    findRow(root, "toas-transcription-connection").control.props.onPress();
    await waitFor(() => transport.calls.length === 2);
    const secondSignal = transport.calls[1].signal;
    endpointEditor.Focus();
    endpointEditor.SetText("https://custom.qwen.test/asr2");
    endpointEditor.Blur();
    expect(secondSignal.aborted).toBe(true);
    gate.resolve({
      status: 200,
      headers: { "content-type": "application/json" },
      body: jsonBytes({ output: { text: "ok" } }),
    });
    await flushMicrotasks(12);
    root = h.render();
    expect(findRow(root, "toas-transcription-connection").props.description).toBe(
      "settings.connection.description"
    );
  });

  test("aborts an in-flight Connection test when disposed", async () => {
    const transport = createConnectionTransport(
      (request, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("Request was cancelled");
            error.category = "cancelled";
            reject(error);
          });
        })
    );
    const h = await createPage({ transport });
    const root = h.render();
    findRow(root, "toas-transcription-connection").control.props.onPress();
    await waitFor(() => transport.calls.length === 1);
    const signal = transport.calls[0].signal;
    h.page.dispose();
    expect(signal.aborted).toBe(true);
    await flushMicrotasks(12);
  });
});
