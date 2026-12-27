// Standalone OpenCode desktop window half for Toas voice input. All state is
// local to this window half; processing runs through the shared Core using
// OpenCode's Audio, Http, Secrets, and Store services.

import { providers as providerRegistry } from "../../core/providers/registry.js";
import { VoiceInputController } from "./controller.js";
import { createProcessorRunner } from "./runner.js";
import { SecretStore } from "./secrets.js";
import { createSettingsPage } from "./settings.js";
import { createPluginTransport } from "./transport.js";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
  const App = ctx.GetService("App");
  const AudioCapture = ctx.GetService("Audio");
  const Composer = ctx.GetService("Composer");
  const Console = ctx.GetService("Console");
  const Http = ctx.GetService("Http");
  const I18n = ctx.GetService("I18n");
  const Layout = ctx.GetService("Layout");
  const Menu = ctx.GetService("Menu");
  const Secrets = ctx.GetService("Secrets");
  const Sessions = ctx.GetService("Sessions");
  const Store = ctx.GetService("Store");
  const System = ctx.GetService("System");
  const Timeline = ctx.GetService("Timeline");
  const Toast = ctx.GetService("Toast");

  const changed = ctx.CreateSignal();
  const configStore = Store.Value("processing-config", {});
  const contextStore = Store.Value("context", "");
  const audioQualityStore = Store.Value("audio-quality", "standard");
  const minDurationStore = Store.Value("minimum-recording-duration", 600);

  const logError = (error) => {
    const message = String(error?.stack ?? error?.message ?? error ?? "");
    Console.Error("[toas] " + message);
  };

  const secretStore = new SecretStore({
    secrets: Secrets,
    providers: providerRegistry,
    onError: (error, meta) => {
      const key = meta?.storageKey ? " (" + meta.storageKey + ")" : "";
      const message = String(error?.message ?? error ?? "");
      Console.Warn("[toas] Could not read secret" + key + ": " + message);
    },
  });
  secretStore.ensureLoaded().catch(logError);

  const transport = createPluginTransport({ http: Http });
  const runner = createProcessorRunner({ providers: providerRegistry, transport });

  let commands = [];
  let controller = null;
  let settings = null;
  let settingsContribution = null;

  controller = new VoiceInputController({
    services: {
      AudioCapture,
      Composer,
      App,
      System,
      Toast,
      I18n,
      Layout,
      Sessions,
      Timeline,
    },
    providers: providerRegistry,
    stores: {
      configStore,
      contextStore,
      audioQualityStore,
      minDurationStore,
    },
    secretStore,
    runner,
    onStateChange: () => {
      changed.Fire();
      refreshCommands();
    },
  });

  settings = createSettingsPage({
    ui,
    ctx,
    i18n: I18n,
    providers: providerRegistry,
    stores: {
      configStore,
      contextStore,
      audioQualityStore,
      minDurationStore,
    },
    secretStore,
    changed,
    toast: Toast,
    menu: Menu,
    transport,
    onError: logError,
  });
  settingsContribution = ctx.AddSettingsPage(settings.spec());

  // In OpenCode 1.22, composer.toolbar slot content is cached with the composer
  // toolbar region and does not rebuild on ScriptSignal.Fire alone. Blurring an
  // unrendered plugin editor asks the host for its Redraw request (bumping this
  // plugin's contribution scopes) with no focus or text side effects, so the
  // mic slot refreshes immediately on every phase change.
  const redrawEditor = ctx.CreateEditor("");
  changed.Connect(() => {
    try {
      redrawEditor.Blur();
    } catch {
      // Redraw is best-effort; state changes still apply on the next host event.
    }
  });

  function runController(promise) {
    Promise.resolve(promise).catch(logError);
  }

  function refreshCommands() {
    for (const command of commands) {
      command.Refresh();
    }
  }

  function registerCommands() {
    for (const command of commands) {
      command.Withdraw();
    }
    commands = [
      ctx.AddCommand({
        id: "toggle",
        title: I18n.T("command.toggle"),
        description: I18n.T("command.toggle.description"),
        keywords: "toas voice dictation microphone speech",
        group: I18n.T("command.group"),
        section: "prompt",
        run: () => {
          runController(controller.toggle());
          return true;
        },
      }),
      ctx.AddCommand({
        id: "cancel",
        title: I18n.T("command.cancel"),
        description: I18n.T("command.cancel.description"),
        keywords: "toas cancel discard microphone speech",
        group: I18n.T("command.group"),
        section: "prompt",
        hidden: () => !controller.isActive(),
        enabled: () => controller.isActive(),
        run: () => {
          controller.cancel();
          return true;
        },
      }),
    ];
  }

  function press() {
    runController(controller.toggle());
  }

  function renderMic(view) {
    const phase = controller.phase();
    if (phase === "transcribing" || phase === "refining") {
      const key = phase === "refining" ? "button.refining" : "button.transcribing";
      const label = I18n.T(key);
      return ui.box(
        {
          key: "toas-mic",
          w: 28,
          h: 28,
          center: true,
          radius: 6,
          fill: "surface-2",
          role: "status",
          label,
          help: label,
        },
        [ui.loader({ size: 16 })]
      );
    }
    if (phase === "recording") {
      const label = I18n.T("button.stop");
      return ui.iconButton({
        key: "toas-mic",
        icon: "stop",
        size: "normal",
        variant: "ghost",
        color: "status-danger",
        label,
        help: label,
        onPress: view.Handler(press),
      });
    }
    const label = I18n.T("button.dictate");
    return ui.iconButton({
      key: "toas-mic",
      icon: "mic",
      size: "normal",
      variant: "ghost",
      label,
      help: label,
      onPress: view.Handler(press),
    });
  }

  registerCommands();

  I18n.Changed.Connect(() => {
    registerCommands();
    if (settingsContribution) {
      settingsContribution.Withdraw();
    }
    settingsContribution = ctx.AddSettingsPage(settings.spec());
    changed.Fire();
  });

  ctx.Disposing.Connect(() => {
    controller.dispose();
    settings.dispose();
  });

  ctx.AddSlot({
    id: "mic",
    at: "composer.toolbar",
    order: 10,
    render: (view, props) =>
      view.Memo(
        "toas-mic",
        [
          controller.phase(),
          changed.Version(),
          I18n.Locale().id,
          props?.compact ? "c" : "w",
        ].join("|"),
        () => renderMic(view, props)
      ),
  });
});