import { readFileSync } from 'node:fs'
import { expect,it } from 'vitest'
import { containsOnlyOpusSilence } from './opusSilence'
import { hasRecordedSignal } from '../src/features/macro/recordingSignal'

it('rejects WebM Opus silence and passes a quiet encoded signal',async()=>{
  for(const [name,silent] of [['silent-opus.webm',true],['quiet-tone.webm',false]] as const){
    expect(await containsOnlyOpusSilence(new Blob([readFileSync('worker/fixtures/'+name)]))).toBe(silent)
  }
})
it('accepts a brief quiet signal surrounded by silence in either channel',()=>{
  const samples=new Float32Array(16000)
  const buffer={sampleRate:16000,numberOfChannels:2,getChannelData:(channel:number)=>channel===1?samples:new Float32Array(16000)} as AudioBuffer
  expect(hasRecordedSignal(buffer)).toBe(false)
  samples.fill(0.001,8000,8160)
  expect(hasRecordedSignal(buffer)).toBe(true)
})
