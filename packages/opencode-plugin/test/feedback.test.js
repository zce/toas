import { describe, expect, test } from "bun:test";
import { presentFailure, presentationCategory } from "../src/feedback.js";

const i18n = { T: (key) => key };

describe("failure presentation", () => {
  const cases = [
    ["no-text", "failure.noText"],
    ["configuration", "failure.configuration"],
    ["authentication", "failure.authentication"],
    ["not-found", "failure.notFound"],
    ["network", "failure.network"],
    ["timeout", "failure.timeout"],
    ["rate-limited", "failure.rateLimited"],
    ["quota", "failure.quota"],
    ["service", "failure.service"],
    ["invalid-response", "failure.invalidResponse"],
    ["recording", "failure.recording"],
    ["unknown", "failure.unknown"],
  ];

  test("maps every stable category to localized title and guidance keys", () => {
    for (const [category, base] of cases) {
      const presentation = presentFailure({ category }, null, i18n);
      expect(presentation.category).toBe(category);
      expect(presentation.title).toBe(base + ".title");
      expect(presentation.description).toBe(base + ".guidance");
    }
  });

  test("adds the settings action for setup-related failures", () => {
    for (const category of ["configuration", "authentication", "not-found"]) {
      expect(presentFailure({ category }, null, i18n).settingsAction).toBe(true);
    }
    expect(presentFailure({ category: "network" }, null, i18n).settingsAction).toBe(false);
  });

  test("keeps cancellations quiet and falls back from stage or message", () => {
    expect(presentFailure({ category: "cancelled" }, null, i18n)).toBeNull();
    expect(presentFailure(new Error("boom"), "recording", i18n).category).toBe("recording");
    expect(presentFailure(new Error("boom"), "configuration", i18n).category).toBe(
      "configuration"
    );
    expect(presentFailure({ message: "No speech was recognized" }, null, i18n).category).toBe(
      "no-text"
    );
    expect(presentFailure({ category: "weird" }, null, i18n).category).toBe("weird");
    expect(presentFailure({ category: "weird" }, null, i18n).title).toBe(
      "failure.unknown.title"
    );
    expect(presentationCategory({ category: "network" }, "recording")).toBe("network");
  });
});