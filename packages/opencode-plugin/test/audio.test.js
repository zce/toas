import { describe, expect, test } from "bun:test";
import {
  AUDIO_QUALITY_IDS,
  bytesToBase64,
  createAudioInput,
  createSilentWav,
  parseWav,
  resolveAudioQuality,
  resolveMaxSeconds,
  resolveMinimumRecordingDuration,
  resolveSampleRate,
} from "../src/audio.js";
import { makeWav } from "./helpers.js";

describe("base64 encoding", () => {
  test("matches an independent encoder across chunk boundaries", () => {
    const sizes = [0, 1, 2, 3, 4, 255, 3 * 4096 - 1, 3 * 4096, 3 * 4096 + 2, 200000];
    for (const size of sizes) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) {
        bytes[i] = (i * 31 + 7) & 0xff;
      }
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
  });
});

describe("WAV parsing", () => {
  test("reads sample rate and duration from the standard PCM16 header", () => {
    const wav = makeWav({ sampleRate: 16000, channels: 1, frames: 8000 });
    const info = parseWav(wav);
    expect(info.sampleRate).toBe(16000);
    expect(info.channels).toBe(1);
    expect(info.durationMs).toBe(500);
    expect(info.dataBytes).toBe(16000);
  });

  test("handles stereo and empty recordings", () => {
    const stereo = makeWav({ sampleRate: 48000, channels: 2, frames: 24000 });
    expect(parseWav(stereo).durationMs).toBe(500);
    const empty = makeWav({ sampleRate: 16000, channels: 1, frames: 0 });
    expect(parseWav(empty).durationMs).toBe(0);
  });

  test("rejects malformed recordings", () => {
    expect(() => parseWav(new Uint8Array([1, 2, 3]))).toThrow();
    expect(() => parseWav(new Uint8Array(44))).toThrow();
  });

  test("creates a decodable silent PCM16 WAV for connection checks", () => {
    const wav = createSilentWav(16000, 250);
    expect(wav.length).toBe(8044);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe("RIFF");
    expect(Buffer.from(wav.subarray(8, 12)).toString()).toBe("WAVE");
    expect(Buffer.from(wav.subarray(12, 16)).toString()).toBe("fmt ");
    expect(Buffer.from(wav.subarray(36, 40)).toString()).toBe("data");
    expect(view.getUint32(4, true)).toBe(wav.length - 8);
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(8000);
    expect(wav.subarray(44).every((byte) => byte === 0)).toBe(true);
    expect(parseWav(wav)).toMatchObject({ sampleRate: 16000, durationMs: 250 });
  });

  test("builds the Core audio input", () => {
    const wav = makeWav({ sampleRate: 24000, channels: 1, frames: 12000 });
    const prepared = createAudioInput(wav);
    expect(prepared.audio.kind).toBe("audio");
    expect(prepared.audio.mimeType).toBe("audio/wav");
    expect(prepared.audio.sampleRate).toBe(24000);
    expect(prepared.audio.durationMs).toBe(500);
    expect(prepared.audio.base64).toBe(Buffer.from(wav).toString("base64"));
  });
});

describe("audio settings", () => {
  test("resolves quality presets and minimum duration", () => {
    expect(AUDIO_QUALITY_IDS).toEqual(["minimum", "low", "standard", "high", "maximum"]);
    expect(resolveAudioQuality("unknown")).toBe("standard");
    expect(resolveSampleRate("minimum")).toBe(8000);
    expect(resolveSampleRate("maximum")).toBe(48000);
    expect(resolveSampleRate(undefined)).toBe(16000);
    expect(resolveMinimumRecordingDuration(undefined)).toBe(600);
    expect(resolveMinimumRecordingDuration("650")).toBe(650);
    expect(resolveMinimumRecordingDuration(100)).toBe(200);
    expect(resolveMinimumRecordingDuration(5000)).toBe(2000);
    expect(resolveMinimumRecordingDuration("nope")).toBe(600);
    expect(resolveMinimumRecordingDuration("")).toBe(600);
    expect(resolveMaxSeconds(48000)).toBe(262);
    expect(resolveMaxSeconds(16000)).toBe(600);
  });
});