export const SILENT_RECORDING = 'The microphone captured silence. Record again.'
export const UNCLEAR_RECORDING = 'The recording could not be transcribed reliably. Record again.'

/** Look for audio above the digital noise floor, including quiet or brief speech. */
export function hasRecordedSignal(buffer: AudioBuffer): boolean {
  const windowSize = Math.max(1, Math.round(buffer.sampleRate * 0.01))
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel)
    for (let start = 0; start < samples.length; start += windowSize) {
      const end = Math.min(start + windowSize, samples.length)
      let energy = 0
      for (let i = start; i < end; i++) energy += samples[i] * samples[i]
      if (energy > (end - start) * 1e-8) return true
    }
  }
  return false
}

export async function checkRecording(blob: Blob) {
  if (!blob.size) throw new Error(SILENT_RECORDING)
  // A finished file can differ from the signal seen by the live microphone meter.
  const context = new OfflineAudioContext(1, 1, 16000)
  const decoded = await context.decodeAudioData(await blob.arrayBuffer())
    .catch(() => { throw new Error('The recording could not be read. Record again.') })
  if (!hasRecordedSignal(decoded)) throw new Error(SILENT_RECORDING)
}
