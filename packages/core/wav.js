// Pure PCM16 mono WAV construction shared by hosts.

export function wavHeader(pcmBytes, sampleRate) {
  const header = new Uint8Array(44)
  const view = new DataView(header.buffer)
  const writeAscii = (offset, value) => {
    for (let i = 0; i < value.length; i++) header[offset + i] = value.charCodeAt(i)
  }

  const blockAlign = 2
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, pcmBytes, true)
  return header
}

export function createSilentWav(sampleRate = 16000, durationMs = 250) {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16000
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  const dataBytes = Math.floor((rate * duration) / 1000) * 2
  const wav = new Uint8Array(44 + dataBytes)
  wav.set(wavHeader(dataBytes, rate))
  return wav
}
