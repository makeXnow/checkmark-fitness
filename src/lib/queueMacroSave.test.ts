import { describe, expect, it } from 'vitest'
import { queueMacroSave } from './queueMacroSave'

type Diary = { updatedAt: number; cards: string[] }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('optimistic diary saves', () => {
  it('shows transcription and parsed cards immediately despite a slow save; old acknowledgements never resurrect placeholders', async () => {
    let current: Diary = { updatedAt: 10, cards: [] }
    let pending: Diary | null = null
    let version = 0
    const writes: { snapshot: Diary; revision: number | undefined }[] = []
    const responses = [deferred<{ updatedAt: number }>(), deferred<{ updatedAt: number }>(), deferred<{ updatedAt: number }>()]
    let queue = Promise.resolve()
    function edit(cards: string[]) {
      const mine = ++version
      queue = queueMacroSave(queue, { ...current, cards }, {
        read: () => current,
        publish: value => { current = value },
        pending: value => { pending = value },
        persist: (snapshot, revision) => {
          writes.push({ snapshot, revision })
          return responses[writes.length - 1].promise
        },
        isCurrent: () => true, isLatest: () => mine === version, saved: () => {},
      })
      return queue
    }
    const first = edit(['transcribing'])
    expect(current.cards).toEqual(['transcribing'])
    const second = edit(['processing: two rice cakes'])
    const last = edit(['Rice cakes: 2'])
    expect(current.cards).toEqual(['Rice cakes: 2'])
    await Promise.resolve()
    expect(writes).toHaveLength(1)
    responses[0].resolve({ updatedAt: 11 })
    await first
    expect(current.cards).toEqual(['Rice cakes: 2'])
    expect(current.updatedAt).toBe(11)
    expect(pending).not.toBeNull()
    await Promise.resolve()
    expect(writes[1].revision).toBe(11)
    responses[1].resolve({ updatedAt: 12 })
    await second
    await Promise.resolve()
    expect(writes[2].revision).toBe(12)
    responses[2].resolve({ updatedAt: 13 })
    await last
    expect(current).toEqual({ updatedAt: 13, cards: ['Rice cakes: 2'] })
    expect(pending).toBeNull()
  })

  it('preserves a deletion while an older save is in flight and cancels writes after a failure generation changes', async () => {
    let current: Diary = { updatedAt: 10, cards: [] }
    let generation = 0
    const response = deferred<{ updatedAt: number }>()
    const deps = {
      read: () => current,
      publish: (value: Diary) => { current = value },
      pending: () => {},
      persist: async () => response.promise,
      isCurrent: () => generation === 0,
      isLatest: () => false,
      saved: () => {},
    }
    const first = queueMacroSave(Promise.resolve(), { ...current, cards: ['old card'] }, deps)
    const second = queueMacroSave(first, { ...current, cards: [] }, deps)
    expect(current.cards).toEqual([])
    await Promise.resolve()
    generation++
    response.resolve({ updatedAt: 11 })
    await second
    expect(current).toEqual({ updatedAt: 10, cards: [] })
  })
})

it('does not display an accepted edit or send it until the phone transaction commits',async()=>{
  let displayed='old', staged='old',writes=0
  const disk=deferred<void>()
  const saved=queueMacroSave(Promise.resolve(),{updatedAt:1,cards:['new']},{
    durable:()=>disk.promise,stage:()=>{staged='new'},
    publish:()=>{displayed='new'},pending:()=>{},read:()=>({updatedAt:1,cards:['new']}),
    persist:async()=>{writes++;return {updatedAt:2}},isCurrent:()=>true,isLatest:()=>true,saved:()=>{},
  })
  expect(staged).toBe('new');expect(displayed).toBe('old');expect(writes).toBe(0)
  disk.resolve();await saved
  expect(displayed).toBe('new');expect(writes).toBe(1)
})

it('keeps voice entries that arrive while a local food edit is committing', async () => {
  const disk = deferred<void>()
  let staged: Diary = { updatedAt: 10, cards: [] }
  const visible: string[][] = []
  const save = queueMacroSave(Promise.resolve(), { updatedAt: 10, cards: ['Noodles'] }, {
    stage: value => { staged = value },
    durable: () => disk.promise,
    read: () => staged,
    publish: value => { staged = value; visible.push(value.cards) },
    pending: () => {},
    persist: async snapshot => {
      expect(snapshot.cards).toEqual(['Noodles'])
      return { updatedAt: 11 }
    },
    isCurrent: () => true,
    isLatest: () => true,
    saved: () => {},
  })

  staged = { ...staged, cards: ['Noodles', 'Chicken Breast', 'Broccoli'] }
  disk.resolve()
  await save

  expect(visible).toEqual([
    ['Noodles', 'Chicken Breast', 'Broccoli'],
    ['Noodles', 'Chicken Breast', 'Broccoli'],
  ])
})
it('does not claim an entry is saved when the phone transaction fails',async()=>{
  let displayed=false,writes=0
  await expect(queueMacroSave(Promise.resolve(),{updatedAt:1},{durable:async()=>{throw new Error('storage full')},publish:()=>{displayed=true},pending:()=>{},read:()=>({updatedAt:1}),persist:async()=>{writes++;return{updatedAt:2}},isCurrent:()=>true,isLatest:()=>true,saved:()=>{}})).rejects.toThrow('storage full')
  expect(displayed).toBe(false);expect(writes).toBe(0)
})
