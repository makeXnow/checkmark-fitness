import { EncodedPacketSink, Input, BufferSource, WEBM } from 'mediabunny'

/** Recognize a stream made entirely of Opus single-frame digital silence packets.
 * Works for previously queued recordings, including clients without capture validation.
 */
export async function containsOnlyOpusSilence(blob: Blob): Promise<boolean> {
  const signature = new DataView(await blob.slice(0,4).arrayBuffer())
  if (signature.byteLength < 4 || signature.getUint32(0) !== 0x1a45dfa3) return false
  const input = new Input({ formats:[WEBM], source:new BufferSource(await blob.arrayBuffer()) })
  try {
    const tracks = await input.getAudioTracks()
    if (!tracks.length) return true
    for (const track of tracks) {
      if (await track.getCodec() !== 'opus') return false
      for await (const packet of new EncodedPacketSink(track).packets()) {
        const bytes = packet.data
        if (bytes.length !== 3 || (bytes[0] & 3) !== 0 || (bytes[0] >> 3) < 16 ||
            bytes[1] !== 0xff || bytes[2] !== 0xfe) return false
      }
    }
    return true
  } finally { input.dispose() }
}
