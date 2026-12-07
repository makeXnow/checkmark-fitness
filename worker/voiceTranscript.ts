import { ALL_FORMATS, BlobSource, Input } from 'mediabunny'

const MAX_WORDS_PER_SECOND = 8
const WORD_ALLOWANCE = 5

/** Reject output that could not plausibly have been spoken in the uploaded clip. */
export async function transcriptExceedsRecording(text: string, audio: Blob): Promise<boolean> {
  const words = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0
  if (words <= WORD_ALLOWANCE) return false

  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(audio) })
  try {
    const tracks = await input.getAudioTracks()
    if (!tracks.length) return false
    const duration = await input.computeDuration(tracks, { skipLiveWait: true })
    return Number.isFinite(duration) && duration > 0 && words > duration * MAX_WORDS_PER_SECOND + WORD_ALLOWANCE
  } catch {
    // The transcription provider can accept formats this demuxer cannot inspect.
    return false
  } finally {
    input.dispose()
  }
}
