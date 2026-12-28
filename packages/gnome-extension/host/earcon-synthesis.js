import { wavHeader } from '../core/wav.js'

export const CUE_STYLES = ['tap', 'crystal', 'pulse', 'halo']
export const DEFAULT_START_CUE = 'crystal'
export const DEFAULT_END_CUE = 'tap'

const RATE = 16000
const INV_RATE = 1 / RATE
const TAU = Math.PI * 2
const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1

// Each tone: start/end frequency (Hz), duration (s), amplitude,
// waveform, attack (s), release (s), and start delay (s).
const tones = {
  tap: {
    start: [
      [735, 690, .088, .16, 'triangle', .003, .063, 0],
      [1130, 1130, .045, .042, 'sine', .002, .032, 0],
      [870, 870, .135, .055, 'sine', .011, .107, .028]
    ],
    end: [
      [590, 555, .110, .118, 'triangle', .004, .082, 0],
      [790, 790, .058, .030, 'sine', .003, .046, 0],
      [440, 440, .150, .043, 'sine', .012, .117, .020]
    ]
  },
  crystal: {
    start: [
      [740, 740, .200, .092, 'sine', .004, .184, 0],
      [1110, 1110, .210, .072, 'sine', .005, .196, .048],
      [1480, 1480, .095, .016, 'sine', .005, .080, .049]
    ],
    end: [
      [990, 990, .140, .068, 'sine', .003, .123, 0],
      [660, 660, .225, .095, 'sine', .008, .205, .042],
      [1320, 1320, .085, .013, 'sine', .006, .072, .048]
    ]
  },
  pulse: {
    start: [
      [620, 640, .061, .118, 'triangle', .002, .047, 0],
      [1060, 1060, .037, .020, 'sine', .001, .029, 0],
      [780, 810, .085, .144, 'triangle', .003, .069, .079],
      [1400, 1400, .031, .019, 'sine', .002, .023, .080]
    ],
    end: [
      [810, 780, .061, .109, 'triangle', .002, .050, 0],
      [560, 540, .100, .102, 'triangle', .003, .083, .073],
      [1030, 1030, .032, .012, 'sine', .002, .026, .072]
    ]
  },
  halo: {
    start: [
      [520, 535, .230, .069, 'sine', .052, .147, 0],
      [780, 780, .250, .052, 'sine', .066, .151, .020],
      [1040, 1040, .210, .017, 'sine', .075, .123, .031]
    ],
    end: [
      [660, 645, .205, .062, 'sine', .035, .130, 0],
      [440, 440, .238, .078, 'sine', .046, .160, .028],
      [880, 880, .150, .014, 'sine', .035, .092, .025]
    ]
  }
}

const durations = {
  tap: { start: 170, end: 190 },
  crystal: { start: 270, end: 280 },
  pulse: { start: 180, end: 190 },
  halo: { start: 290, end: 280 }
}

export function cueDurationMs(kind, style) {
  return durations[style]?.[kind] ?? 0
}

export function cueByteLength(kind, style) {
  return 44 + Math.ceil(RATE * cueDurationMs(kind, style) / 1000) * 2
}

export function synthesizeCue(kind, style) {
  const parts = tones[style]?.[kind]
  if (!parts) {
    throw new Error('Invalid cue')
  }

  const sampleCount = Math.ceil(RATE * cueDurationMs(kind, style) / 1000)
  const mixBuffer = new Float32Array(sampleCount)

  // Tone-outer loop visits only each tone's active [startIdx, endIdx) window
  // and computes triangle waves algebraically (exact match to 2/pi * asin(sin)).
  for (let p = 0; p < parts.length; p++) {
    const [startHz, endHz, duration, volume, waveform, attack, release, delay] = parts[p]
    const startIdx = Math.max(0, Math.ceil(delay * RATE))
    const endIdx = Math.min(sampleCount, Math.ceil((delay + duration) * RATE))
    const invAttack = 1 / attack
    const invRelease = 1 / release
    const sweep = (endHz - startHz) / (2 * duration)
    const isTriangle = waveform === 'triangle'

    if (isTriangle) {
      for (let i = startIdx; i < endIdx; i++) {
        const toneTime = i * INV_RATE - delay
        if (toneTime < 0 || toneTime >= duration) continue
        const cycles = startHz * toneTime + sweep * toneTime * toneTime
        const f = cycles - Math.floor(cycles)
        const wave = f < 0.25 ? 4 * f : f < 0.75 ? 2 - 4 * f : 4 * f - 4
        const aEnv = toneTime * invAttack
        const rEnv = (duration - toneTime) * invRelease
        let env = aEnv < rEnv ? aEnv : rEnv
        if (env > 1) env = 1
        else if (env < 0) env = 0
        mixBuffer[i] += wave * volume * env
      }
    } else if (sweep === 0) {
      // Constant-frequency sine via Float64 phasor rotation (2 trig calls total per tone).
      const omega = TAU * startHz * INV_RATE
      const cosW = Math.cos(omega)
      const sinW = Math.sin(omega)
      let t0 = startIdx * INV_RATE - delay
      let idx = startIdx
      while (idx < endIdx && t0 < 0) { idx++; t0 = idx * INV_RATE - delay }
      const phase0 = TAU * startHz * t0
      let s = Math.sin(phase0)
      let c = Math.cos(phase0)
      for (let i = idx; i < endIdx; i++) {
        const toneTime = i * INV_RATE - delay
        if (toneTime >= duration) break
        const aEnv = toneTime * invAttack
        const rEnv = (duration - toneTime) * invRelease
        let env = aEnv < rEnv ? aEnv : rEnv
        if (env > 1) env = 1
        else if (env < 0) env = 0
        mixBuffer[i] += s * volume * env
        const ns = s * cosW + c * sinW
        const nc = c * cosW - s * sinW
        s = ns
        c = nc
      }
    } else {
      for (let i = startIdx; i < endIdx; i++) {
        const toneTime = i * INV_RATE - delay
        if (toneTime < 0 || toneTime >= duration) continue
        const angle = TAU * (startHz * toneTime + sweep * toneTime * toneTime)
        const aEnv = toneTime * invAttack
        const rEnv = (duration - toneTime) * invRelease
        let env = aEnv < rEnv ? aEnv : rEnv
        if (env > 1) env = 1
        else if (env < 0) env = 0
        mixBuffer[i] += Math.sin(angle) * volume * env
      }
    }
  }

  const wav = new Uint8Array(44 + sampleCount * 2)
  wav.set(wavHeader(sampleCount * 2, RATE))

  if (IS_LITTLE_ENDIAN) {
    const pcm = new Int16Array(wav.buffer, 44, sampleCount)
    for (let i = 0; i < sampleCount; i++) {
      let scaled = mixBuffer[i] * 0.86
      if (scaled > 1) scaled = 1
      else if (scaled < -1) scaled = -1
      pcm[i] = Math.round(scaled * 32767)
    }
  } else {
    const view = new DataView(wav.buffer)
    for (let i = 0; i < sampleCount; i++) {
      let scaled = mixBuffer[i] * 0.86
      if (scaled > 1) scaled = 1
      else if (scaled < -1) scaled = -1
      view.setInt16(44 + i * 2, Math.round(scaled * 32767), true)
    }
  }

  return wav
}
