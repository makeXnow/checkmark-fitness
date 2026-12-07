import { checkRecording, SILENT_RECORDING, UNCLEAR_RECORDING } from './recordingSignal'
import { useVoiceInbox, type RefreshVoiceDiary, type VoiceJob } from './useVoiceInbox'
import { readDurableAudio, saveDurableAudio, readDurableScan, saveScanDraft, removeMediaDraft } from '../../lib/durableMacroStore'
import { getApiProfile } from '../../core/apiProfile'
import { findMatchingLibraryFood, indexFoodLibrary, searchFoodLibrary } from './foodLibrary'
import { localDateISO } from '../../lib/localDate'
import { FoodSelectionFab, SelectableFoodCard } from './FoodSelectionControls'
import { canCopyDiaryFood, copyDiaryFood, libraryFoodDayItem } from './foodSelection'
import {
  ArrowUp,
  Camera,
  Loader2,
  Mic,
  NotebookText,
  Plus,
  ScanText,
  Trash2,
  X,
  Pencil,
  BicepsFlexed,
  Flame,
  AlertCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { fireConfettiFromElement } from '../../lib/confetti'
import { createPortal } from 'react-dom'
import { parseDiaryInput, persistDiaryEntry, readSavedScanImage, aiVisionJson, fatSecretBarcodeLookup, MacroEstimateError, macroEstimateItem, transcribeAudio, uploadPackagingScanImages } from '../../core/api'
import {
  scheduleScrollContainerToTop,
  useScrollIntoViewWithin,
} from '../../lib/scrollIntoViewWithin'
import { proteinGramsFromPct } from './macroCalculator'
import type { MacroCustomFood, MacroDayItem, MacroGoals, ProteinTrackMode } from '../../types/domain'
import { compareDiaryEntryTime } from '../../lib/macroEntryTime'
import {
  buildDayItemServingFields,
  formatServingDisplay,
  isBarcodeFatSecretItem,
  macroEstimateFatSecretIndex,
  macroItemDisplayEmoji,
  macroItemDisplayName,
  macroItemServingFields,
  macroDayItemHasStoredMacros,
  macroDayItemNeedsEstimate,
  normalizeDiaryLabel,
  normalizeMacroDayItemStatus,
  parseServingDefinition,
  resolveCanonicalBaseMacros,
  scaleFatSecretServing,
  sortCustomFoodsByUsage,
} from './macroLib'
import { getFatSecretV7Cache, setFatSecretV7Cache } from './macroFatSecretCache'
import type { UnitFamily, V7ServingRelationship } from './macroAiSchemas'
import {
  MacroFoodEditCard,
  MacroFoodViewCard,
  applyDayMacroEditChange,
  itemToEditFields,
  libraryFoodToEditFields,
  macroItemAuditTrail,
  MACRO_FIELD_AUTOSAVE_MS,
  shouldAutosaveMacroFields,
  type MacroFoodEditFields,
} from './MacroFoodCard'
import { useDebouncedCallback } from '../../lib/useDebouncedCallback'
import { QuickScanPanel, prewarmCameraStream } from './QuickScanPanel'
import {
  buildPackagingAskItem,
  buildPackagingDayItem,
  buildPackagingFailItem,
  frontFromPackagingSnapshot,
  nutritionFromPackagingSnapshot,
  PackagingResolveError,
  parsePackagingFront,
  parsePackagingNutrition,
} from './packagingScan'

type QuickScanState = {
  isOpen: boolean
  frontPreview: string | null
  nutritionPreview: string | null
  frontStatus: 'idle' | 'processing' | 'done' | 'error'
  nutritionStatus: 'idle' | 'processing' | 'done' | 'error'
  frontData: Record<string, unknown> | null
  nutritionData: Record<string, unknown> | null
  addToDatabase: boolean
}

const EMPTY_QUICK_SCAN: QuickScanState = {
  isOpen: false,
  frontPreview: null,
  nutritionPreview: null,
  frontStatus: 'idle',
  nutritionStatus: 'idle',
  frontData: null,
  nutritionData: null,
  addToDatabase: true,
}

const MAX_RECORDING_MS = 3 * 60 * 1000

/** Safari often records mp4/aac; Chrome uses webm. OpenAI needs the real container type. */
function preferredRecorderMimeType(): string {
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t
  }
  return ''
}

const MIC_WAVE_BAR_COUNT = 20
const MIC_WAVE_CALIBRATION_FRAMES = 24
const MIC_WAVE_LEVEL_MAX = 165
const MIC_WAVE_SHIFT_MS = 48

function createMicWaveHistory(): number[] {
  return Array(MIC_WAVE_BAR_COUNT).fill(0)
}

function advanceMicWaveHistory(history: number[], nextLevel: number): number[] {
  return [...history.slice(1), nextLevel]
}

type MicWaveMeter = {
  noiseFloor: number
  calibrationFrames: number
  speechPeak: number
}

function createMicWaveMeter(): MicWaveMeter {
  return { noiseFloor: 0, calibrationFrames: 0, speechPeak: 72 }
}

/** Stop mic tracks and close AudioContext so other apps (e.g. music) can resume. */
function releaseMicCapture(
  stream: MediaStream | null | undefined,
  audioCtx: AudioContext | null | undefined,
  rafId: number,
): void {
  if (rafId) cancelAnimationFrame(rafId)
  stream?.getTracks().forEach((t) => {
    if (t.readyState === 'live') t.stop()
  })
  if (audioCtx && audioCtx.state !== 'closed') {
    void audioCtx.close().catch(() => {})
  }
}

/** UI-only mic level for the recording waveform (not used for transcription). */
function measureMicWaveLevel(analyser: AnalyserNode, sampleRate: number, meter: MicWaveMeter): number {
  const freqBuffer = new Uint8Array(analyser.frequencyBinCount)
  analyser.getByteFrequencyData(freqBuffer)

  const binHz = sampleRate / analyser.fftSize
  const lowBin = Math.max(1, Math.floor(140 / binHz))
  const highBin = Math.min(freqBuffer.length - 1, Math.ceil(3200 / binHz))

  let sum = 0
  let peak = 0
  for (let i = lowBin; i <= highBin; i++) {
    sum += freqBuffer[i]
    peak = Math.max(peak, freqBuffer[i])
  }
  const bandCount = Math.max(1, highBin - lowBin + 1)
  const avg = sum / bandCount
  const speechEnergy = peak * 0.15 + avg * 0.85

  if (meter.calibrationFrames < MIC_WAVE_CALIBRATION_FRAMES) {
    meter.calibrationFrames += 1
    meter.noiseFloor =
      meter.calibrationFrames === 1 ? speechEnergy : meter.noiseFloor * 0.8 + speechEnergy * 0.2
    return 0
  }

  if (speechEnergy < meter.noiseFloor * 1.15) {
    meter.noiseFloor = meter.noiseFloor * 0.994 + speechEnergy * 0.006
  }

  const gate = meter.noiseFloor * 1.5
  const voiceEnergy = Math.max(0, speechEnergy - gate)
  if (voiceEnergy <= 0) return 0

  if (voiceEnergy > meter.speechPeak) {
    meter.speechPeak = meter.speechPeak * 0.996 + voiceEnergy * 0.004
  } else {
    meter.speechPeak = Math.max(56, meter.speechPeak * 0.9992)
  }

  const normalized = Math.min(1, voiceEnergy / meter.speechPeak)
  const curved = Math.pow(normalized, 2.4)
  return Math.round(curved * MIC_WAVE_LEVEL_MAX)
}

function micWaveBarHeight(level: number): number {
  if (level < 6) return 6
  const normalized = level / MIC_WAVE_LEVEL_MAX
  return Math.max(6, Math.min(32, 6 + normalized * 26))
}

function StatusDashboard({
  consumed,
  goal,
  proteinConsumed,
  proteinGoal,
  proteinTrackMode,
  proteinCardRef,
}: {
  consumed: number
  goal: number
  proteinConsumed: number
  proteinGoal: number
  proteinTrackMode: ProteinTrackMode
  proteinCardRef: RefObject<HTMLDivElement>
}) {
  const isOver = consumed > goal
  const trackByGrams = proteinTrackMode === 'grams'
  const proteinProgress = proteinGoal > 0 ? Math.min((proteinConsumed / proteinGoal) * 100, 100) : 0

  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="bg-[var(--color-surface)] p-4 rounded-[var(--radius-card)] border border-[var(--color-border)]">
        <div className="flex items-center gap-2 mb-2 text-[10px] font-black opacity-40 uppercase tracking-widest text-white">
          <div className={isOver ? 'text-red-400 opacity-60' : 'text-emerald-400 opacity-60'}>
            {isOver ? <AlertCircle size={12} strokeWidth={3} /> : <Flame size={12} strokeWidth={3} />}
          </div>
          Calories
        </div>
        <div className="flex items-end justify-between pr-1">
          <span className="text-3xl font-black text-white leading-none">{Math.round(consumed)}</span>
          <span className="text-[11px] font-bold opacity-20 text-white leading-none mb-1">/ {goal}</span>
        </div>
        <div className="w-full bg-white/10 h-1 rounded-full mt-4 overflow-hidden">
          <div
            className={`h-full transition-all duration-700 ${isOver ? 'bg-red-500' : 'bg-emerald-500'}`}
            style={{ width: `${Math.min((consumed / goal) * 100, 100)}%` }}
          />
        </div>
      </div>
      <div
        ref={proteinCardRef}
        className="bg-[var(--color-surface)] p-4 rounded-[var(--radius-card)] border border-[var(--color-border)]"
      >
        <div className="flex items-center gap-2 mb-2 text-[10px] font-black opacity-40 uppercase tracking-widest text-white">
          <div className="text-blue-400 opacity-60">
            <BicepsFlexed size={12} strokeWidth={3} />
          </div>
          {trackByGrams ? 'Protein (g)' : 'Protein %'}
        </div>
        <div className="flex items-end justify-between pr-1">
          <span className="text-3xl font-black text-white leading-none">
            {trackByGrams ? `${Math.round(proteinConsumed)}g` : `${proteinConsumed}%`}
          </span>
          <span className="text-[11px] font-bold opacity-20 text-white leading-none mb-1">
            / {trackByGrams ? `${proteinGoal}g` : `${proteinGoal}%`}
          </span>
        </div>
        <div className="w-full bg-white/10 h-1 rounded-full mt-4 overflow-hidden">
          <div
            className="h-full bg-blue-500 transition-all duration-700"
            style={{ width: `${proteinProgress}%` }}
          />
        </div>
      </div>
    </div>
  )
}


const MAX_AUTO_ESTIMATE_ATTEMPTS = 2

// These are display rows. Server progress must never enter the local diary save queue.
export function voiceJobCards(job:VoiceJob):MacroDayItem[] {
  const base={id:job.id,name:'',amount:'',timestamp:job.timestamp}
  if(job.phase==='estimating') return (job.foods ?? []).map(food=>({...food,timestamp:food.timestamp ?? job.timestamp,status:'pending'}))
  if(job.phase==='splitting') return [{...base,status:'processing_cancellable',rawText:job.transcript}]
  if(job.phase==='failed' || job.phase==='uploadFailed'){
    return [{...base,name:'Voice recording',status:'error',estimateError:job.phase==='uploadFailed'
      ? 'Upload failed. Your recording is saved on this device.' : job.error || 'Processing failed. Your recording is saved.'}]
  }
  return [{...base,status:'transcribing'}]
}

export function MacroVoiceTracker({
  dateKey,
  onVoiceVersion,
  goals,
  logs,
  customFoods,
  onSaveLogs,
  onSaveFoods,
}: {
  onVoiceVersion?: RefreshVoiceDiary
  dateKey: string
  goals: MacroGoals
  logs: Record<string, MacroDayItem[]>
  customFoods: MacroCustomFood[]
  onSaveLogs: (logs: Record<string, MacroDayItem[]>) => void
  onSaveFoods: (foods: MacroCustomFood[]) => void
}) {
  const {jobs:voiceJobs, enqueue:enqueueVoice, takeCard, act:voiceAction,error:voiceError}=useVoiceInbox(dateKey,onVoiceVersion)
  const items = logs[dateKey] || []
  const voiceByCard = new Map<string,VoiceJob>()
  const pendingCards = voiceJobs.flatMap(job => {
    const cards = voiceJobCards(job).filter(card=>!items.some(saved=>saved.id===card.id))
    for(const card of cards) voiceByCard.set(card.id,job)
    return cards
  })
  const diaryCards = [...items, ...pendingCards].reverse().sort((a, b) => compareDiaryEntryTime(b, a))
  const sortedCustomFoods = useMemo(
    () => sortCustomFoodsByUsage(customFoods, logs),
    [customFoods, logs],
  )
  const logsRef = useRef(logs)
  // Parent props are authoritative for membership (deletes must stick). replaceDay updates
  // the ref first for in-flight edits; sync when props catch up — never merge-resurrect.
  useEffect(() => {
    logsRef.current = logs
  }, [logs])
  const customFoodsRef = useRef(customFoods)
  customFoodsRef.current = customFoods
  const estimatingIdsRef = useRef(new Set<string>())
  const estimateControllersRef = useRef(new Map<string, AbortController>())
  const estimateAttemptsRef = useRef(new Map<string, number>())
  const [databasePickLoadingIds, setDatabasePickLoadingIds] = useState<Set<string>>(() => new Set())

  const setDatabasePickLoading = useCallback((id: string, loading: boolean) => {
    setDatabasePickLoadingIds((prev) => {
      const next = new Set(prev)
      if (loading) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const [inputText, setInputText] = useState('')
  const foodSearchIndex = useMemo(() => indexFoodLibrary(sortedCustomFoods), [sortedCustomFoods])
  const visibleCustomFoods = useMemo(
    () => searchFoodLibrary(foodSearchIndex, inputText),
    [foodSearchIndex, inputText],
  )
  const [captureError,setCaptureError]=useState<string|null>(null)
  const [recording, setRecording] = useState(false)
  const [waveHistory, setWaveHistory] = useState<number[]>(() => createMicWaveHistory())
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const micStreamRef = useRef<MediaStream | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const rafRef = useRef<number>(0)
  const micWaveMeterRef = useRef<MicWaveMeter>(createMicWaveMeter())
  const micWaveShiftAtRef = useRef(0)
  const recordingLimitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const processingRefs = useRef<Record<string, AbortController>>({})

  const [quickScan, setQuickScan] = useState<QuickScanState>({
    isOpen: false,
    frontPreview: null,
    nutritionPreview: null,
    frontStatus: 'idle',
    nutritionStatus: 'idle',
    frontData: null,
    nutritionData: null,
    addToDatabase: true,
  })
  const frontPromiseRef = useRef<Promise<unknown> | null>(null)
  const nutritionPromiseRef = useRef<Promise<unknown> | null>(null)
  const quickScanRef = useRef(quickScan)
  quickScanRef.current = quickScan
  const scanPreviewsRef = useRef<Map<string, { front: string; nutrition: string }>>(new Map())

  const [dbModalOpen, setDbModalOpen] = useState(false)
  const [editingItemId, setEditingItemId] = useState<string | null>(null)
  const [editingLibraryFoodId, setEditingLibraryFoodId] = useState<string | null>(null)
  const [selectedFoodKeys, setSelectedFoodKeys] = useState<Set<string>>(() => new Set())
  const selectedItems = diaryCards.filter((item) => selectedFoodKeys.has(`day:${item.id}`))
  const selectedLibraryFoods = customFoods.filter((food) => selectedFoodKeys.has(`library:${food.id}`))
  const selectedCount = selectedItems.length + selectedLibraryFoods.length
  const selectionMode = selectedCount > 0
  const canCopySelection = selectionMode && selectedItems.every(canCopyDiaryFood)
  const scrollContainerRef = useRef<HTMLDivElement>(null)

  const startFoodSelection = (key: string) => {
    setEditingItemId(null)
    setEditingLibraryFoodId(null)
    setSelectedFoodKeys(new Set([key]))
  }

  const toggleFoodSelection = (key: string) => {
    setSelectedFoodKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const deselectFoods = () => setSelectedFoodKeys(new Set())

  useEffect(() => {
    setSelectedFoodKeys((prev) => {
      const next = new Set([...prev].filter((key) => key.startsWith('day:')
        ? diaryCards.some((item) => key === `day:${item.id}`)
        : customFoods.some((food) => key === `library:${food.id}`)))
      return next.size === prev.size ? prev : next
    })
  }, [diaryCards, customFoods])

  useEffect(() => {
    if (!selectionMode) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedFoodKeys(new Set())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectionMode])

  const scrollDietListToTop = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container) return
    scheduleScrollContainerToTop(container)
  }, [])

  useEffect(() => {
    setEditingItemId(null)
    setEditingLibraryFoodId(null)
    setSelectedFoodKeys(new Set())
  }, [dateKey])

  const clearRecordingLimitTimer = useCallback(() => {
    if (recordingLimitTimerRef.current) {
      clearTimeout(recordingLimitTimerRef.current)
      recordingLimitTimerRef.current = null
    }
  }, [])

  const releaseMicHardware = useCallback(() => {
    releaseMicCapture(micStreamRef.current, audioCtxRef.current, rafRef.current)
    rafRef.current = 0
    micStreamRef.current = null
    audioCtxRef.current = null
    mediaRecorderRef.current = null
  }, [])

  const stopRecording = useCallback(() => {
    clearRecordingLimitTimer()
    setRecording(false)
    mediaRecorderRef.current?.stop()
  }, [clearRecordingLimitTimer])

  useEffect(
    () => () => {
      clearRecordingLimitTimer()
      mediaRecorderRef.current?.stop()
      releaseMicHardware()
    },
    [clearRecordingLimitTimer, releaseMicHardware],
  )

  const totals = useMemo(() => {
    return items.reduce(
      (acc, i) => ({
        cal: acc.cal + (i.calories || 0),
        pro: acc.pro + (i.protein || 0),
      }),
      { cal: 0, pro: 0 },
    )
  }, [items])

  const proteinPct = totals.cal > 0 ? Math.round(((totals.pro * 4) / totals.cal) * 100) : 0
  const proteinTrackMode = goals.proteinTrackMode ?? 'percent'
  const proteinGramsGoal =
    goals.proteinGramsGoal ?? proteinGramsFromPct(goals.calorieGoal, goals.proteinPctGoal)
  const proteinCardRef = useRef<HTMLDivElement>(null)
  const prevProteinGramsRef = useRef(totals.pro)

  useEffect(() => {
    prevProteinGramsRef.current = totals.pro
  }, [dateKey])

  useEffect(() => {
    const goalGrams = proteinGramsGoal
    if (goalGrams <= 0) {
      prevProteinGramsRef.current = totals.pro
      return
    }

    const wasBelow = prevProteinGramsRef.current < goalGrams
    const nowAtOrAbove = totals.pro >= goalGrams
    if (wasBelow && nowAtOrAbove && proteinCardRef.current) {
      fireConfettiFromElement(proteinCardRef.current)
    }

    prevProteinGramsRef.current = totals.pro
  }, [totals.pro, proteinGramsGoal])

  const replaceDay = useCallback(
    (fn: (prev: MacroDayItem[]) => MacroDayItem[]) => {
      const key = dateKey
      const prevAll = logsRef.current
      const nextDay = fn(prevAll[key] || [])
      const nextAll = { ...prevAll, [key]: nextDay }
      logsRef.current = nextAll
      onSaveLogs(nextAll)
    },
    [dateKey, onSaveLogs],
  )

  useEffect(() => {
    const stuck = items.filter(
      (i) => i.status === 'processing_cancellable' && i.barcodeLookup && i.name?.trim(),
    )
    if (stuck.length === 0) return
    replaceDay((prev) =>
      prev.map((i) =>
        i.status === 'processing_cancellable' && i.barcodeLookup && i.name?.trim()
          ? { ...i, status: 'ready', barcodeLookup: undefined }
          : i,
      ),
    )
  }, [items, replaceDay])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 130)}px`
  }, [inputText, recording])

  const removeItem = useCallback(
    (id: string) => {
      estimateControllersRef.current.get(id)?.abort()
      processingRefs.current[id]?.abort()
      setEditingItemId((cur) => (cur === id ? null : cur))
      replaceDay((prev) => prev.filter((i) => i.id !== id))
    },
    [replaceDay],
  )

  const calculateMacros = useCallback(
    async (
      id: string,
      item: MacroDayItem,
      extraCtx = '',
      options?: {
        skipFatSecretFetch?: boolean
        aiFatSecretResults?: MacroDayItem['fatSecretResults']
        fatSecretSelectedIndex?: number
        skipFatSecretForAi?: boolean
        userDatabasePick?: boolean
      },
    ) => {
      estimateControllersRef.current.get(id)?.abort()
      const controller = new AbortController()
      estimateControllersRef.current.set(id, controller)
      estimatingIdsRef.current.add(id)
      try {
        const snap = item.parseSnapshot
        const unitFamily = (snap?.unitFamily ?? 'count') as UnitFamily
        const estimated = Boolean(snap?.estimated)
        const searchQ = item.fatSecretSearch?.trim() || snap?.fatSecretSearch?.trim() || ''

        let v7CachedResolution:
          | {
              fatSecretIndex: number
              servingIndex: number
              relationship: V7ServingRelationship
              estimateQuantity?: number | null
              estimateUnit?: string | null
              unitsPerServing?: number | null
            }
          | undefined
        let cachedFoods = item.fatSecretResults
        const skipUserPickPath =
          !options?.userDatabasePick && !options?.skipFatSecretForAi && !options?.aiFatSecretResults?.length

        if (skipUserPickPath && searchQ && !item.fatSecretResults?.length) {
          const hit = getFatSecretV7Cache({
            fatSecretSearch: searchQ,
            unitFamily,
            estimated,
            originalPortion: snap?.originalPortion,
            unit: snap?.unitSingular ?? snap?.unit,
          })
          if (hit) {
            cachedFoods = hit.foods
            v7CachedResolution = {
              fatSecretIndex: hit.selectedFoodIndex,
              servingIndex: hit.selectedServingIndex,
              relationship: hit.relationship,
              estimateQuantity: hit.estimateQuantity,
              estimateUnit: hit.estimateUnit,
              unitsPerServing: hit.unitsPerServing,
            }
          }
        }

        const result = await macroEstimateItem({
          diaryEntry:{date:dateKey,item},
          name: item.name,
          amount: item.amount,
          notes: item.notes,
          fatSecretSearch: item.fatSecretSearch,
          fatSecretResults: cachedFoods,
          aiFatSecretResults: options?.aiFatSecretResults,
          fatSecretSelectedIndex: options?.fatSecretSelectedIndex,
          skipFatSecretForAi: options?.skipFatSecretForAi,
          userDatabasePick: options?.userDatabasePick,
          parseSnapshot: item.parseSnapshot,
          userInput: item.userInput ?? item.rawText,
          skipFatSecretFetch:
            options?.skipFatSecretFetch ??
            Boolean(options?.aiFatSecretResults?.length || v7CachedResolution),
          customFoods: customFoodsRef.current,
          extraCtx,
          v7CachedResolution,
        }, controller.signal)
        if (controller.signal.aborted) return

        const estSnap = result.macroEstimateSnapshot
        const rel = estSnap?.relationshipV7
        const fsIdx = typeof estSnap?.fatSecretIndex === 'number' ? estSnap.fatSecretIndex : null
        const servIdx = typeof estSnap?.servingIndex === 'number' ? estSnap.servingIndex : null
        if (
          skipUserPickPath &&
          searchQ &&
          result.fatSecretResults?.length &&
          rel &&
          rel !== 'NEED_MORE_CANDIDATES' &&
          rel !== 'WRONG_MATCH' &&
          !estSnap?.guardrailFlags?.length &&
          fsIdx != null &&
          fsIdx >= 1 &&
          servIdx != null &&
          servIdx >= 1
        ) {
          setFatSecretV7Cache({
            fatSecretSearch: searchQ,
            unitFamily,
            estimated,
            originalPortion: snap?.originalPortion ?? '',
            unit: snap?.unitSingular ?? snap?.unit,
            foods: result.fatSecretResults,
            selectedFoodIndex: fsIdx,
            selectedServingIndex: servIdx,
            relationship: rel,
            estimateQuantity: estSnap?.estimateQuantity,
            estimateUnit: estSnap?.estimateUnit,
            unitsPerServing: estSnap?.unitsPerServing,
          })
        }

        replaceDay((prev) =>
          prev.map((i) => {
            if (i.id !== id) return i
            if(result.savedEntry) return result.savedEntry
            const libraryFood = result.libraryFoodId
              ? customFoodsRef.current.find((f) => f.id === result.libraryFoodId)
              : undefined
            return {
              ...i,
              ...(libraryFood
                ? normalizeDiaryLabel({
                    name: libraryFood.name,
                    emoji: libraryFood.emoji,
                    fallbackName: libraryFood.name,
                    fallbackEmoji: libraryFood.emoji,
                  })
                : {}),
              calories: result.calories,
              protein: result.protein,
              libraryFoodId: result.libraryFoodId,
              servingType: result.servingType,
              servingSize: result.servingSize,
              servingUnit: result.servingUnit,
              servingMultiplier: result.servingMultiplier,
              baseCalories: result.baseCalories,
              baseProtein: result.baseProtein,
              amount:
                result.servingType != null
                  ? formatServingDisplay(result.servingMultiplier ?? 1, result.servingType)
                  : i.amount,
              fatSecretResults: result.fatSecretResults,
              macroEstimateSnapshot: result.macroEstimateSnapshot ?? i.macroEstimateSnapshot,
              ...(options?.userDatabasePick
                ? { userConfirmedMatch: !options.skipFatSecretForAi ? true : undefined }
                : {}),
              estimateError: undefined,
              status: 'ready',
            }
          }),
        )
      } catch (e) {
        if (controller.signal.aborted) return
        console.error('[macro] estimate failed', e)
        const fs = e instanceof MacroEstimateError ? e.fatSecretResults : undefined
        const msg =
          e instanceof Error && e.message.trim()
            ? e.message.trim()
            : 'Macro estimate failed'
        replaceDay((prev) =>
          prev.map((i) => {
            if (i.id !== id) return i
            if (i.name?.trim()) {
              return {
                ...i,
                status: 'error' as const,
                estimateError: msg,
                ...(fs?.length ? { fatSecretResults: fs } : {}),
              }
            }
            return {
              ...i,
              status: 'editing_raw' as const,
              estimateError: msg,
              ...(fs?.length ? { fatSecretResults: fs } : {}),
            }
          }),
        )
      } finally {
        if (estimateControllersRef.current.get(id) === controller) {
          estimateControllersRef.current.delete(id)
          estimatingIdsRef.current.delete(id)
        }
      }
    },
    [replaceDay,dateKey],
  )

  const estimateMacrosForItem = useCallback(
    (
      item: MacroDayItem,
      extraCtx = '',
      options?: {
        skipFatSecretFetch?: boolean
        aiFatSecretResults?: MacroDayItem['fatSecretResults']
        fatSecretSelectedIndex?: number
        skipFatSecretForAi?: boolean
        userDatabasePick?: boolean
      },
    ) => {
      if (estimatingIdsRef.current.has(item.id)) return
      const day = logsRef.current[dateKey] || []
      const latest = day.find((i) => i.id === item.id) ?? item
      void calculateMacros(latest.id, latest, extraCtx, options)
    },
    [calculateMacros, dateKey],
  )

  const reestimateWithDatabaseMatch = useCallback(
    (item: MacroDayItem, foodIndex: number | null) => {
      const foods = item.fatSecretResults
      if (!foods?.length) return
      if (estimatingIdsRef.current.has(item.id)) return
      const currentFs = macroEstimateFatSecretIndex(item.macroEstimateSnapshot)
      if (foodIndex === null && currentFs === null) return
      if (foodIndex !== null && currentFs === foodIndex) return
      if (foodIndex !== null && (foodIndex < 1 || foodIndex > foods.length)) return

      const nextSnapshot =
        foodIndex === null
          ? { libraryIndex: null, fatSecretIndex: null }
          : { libraryIndex: null, fatSecretIndex: foodIndex }

      const estimateItem: MacroDayItem = {
        ...item,
        macroEstimateSnapshot: nextSnapshot,
      }

      replaceDay((prev) => prev.map((i) => (i.id === item.id ? estimateItem : i)))

      void (async () => {
        setDatabasePickLoading(item.id, true)
        try {
          if (foodIndex === null) {
            await calculateMacros(estimateItem.id, estimateItem, '', {
              skipFatSecretFetch: true,
              skipFatSecretForAi: true,
              userDatabasePick: true,
            })
            return
          }
          await calculateMacros(estimateItem.id, estimateItem, '', {
            aiFatSecretResults: [foods[foodIndex - 1]!],
            fatSecretSelectedIndex: foodIndex,
            userDatabasePick: true,
          })
        } finally {
          setDatabasePickLoading(item.id, false)
        }
      })()
    },
    [calculateMacros, replaceDay, setDatabasePickLoading],
  )

  const startParsingFlow = useCallback(
    async (id: string, rawText: string, opts?: { userEditedText?: boolean }) => {
      // Guard the same card against double submission. A new recording of the
      // same words is a separate action and must not silently disappear.
      if (processingRefs.current[id]) return
      const controller = new AbortController()
      processingRefs.current[id] = controller
      try {
        const input=logsRef.current[dateKey]?.find(i=>i.id===id)
        if(!input) return
        const newItems=await parseDiaryInput(dateKey,input,rawText,Boolean(opts?.userEditedText),controller.signal)
        if (controller.signal.aborted || !logsRef.current[dateKey]?.some((i) => i.id === id)) return
        if (newItems.length) {
          replaceDay((prev) => [...prev.filter((i) => i.id !== id), ...newItems])
          scrollDietListToTop()
          newItems.forEach((it) => void estimateMacrosForItem(it))
        }
      } catch (error) {
        if (controller.signal.aborted) return
        const estimateError = error instanceof Error ? error.message : 'Food parsing failed. Try again.'
        replaceDay((prev) => prev.map((i) => (i.id === id ? { ...i, status: 'editing_raw', rawText, estimateError } : i)))
      } finally {
        if (processingRefs.current[id] === controller) delete processingRefs.current[id]
      }
    },
    [dateKey, estimateMacrosForItem, replaceDay, scrollDietListToTop],
  )

  const failPackagingItem = useCallback(
    (
      id: string,
      message: string,
      ctx?: {
        amountText?: string
        front?: { name: string; emoji: string } | null
        nutrition?: import('./packagingScan').PackagingNutritionData | null
        imageKeys?: { frontKey?: string; nutritionKey?: string }
      },
    ) => {
      replaceDay((prev) =>
        prev.map((i) => {
          if (i.id !== id) return i
          const amountText =
            ctx?.amountText ||
            i.packagingSnapshot?.amountText ||
            (i.userInput || '').replace(/^Scanning:\s*/i, '') ||
            i.amount ||
            '1 serving'
          return {...buildPackagingFailItem({
            id,
            message,
            amountText,
            front: ctx?.front ?? (i.packagingSnapshot ? frontFromPackagingSnapshot(i.packagingSnapshot) : null),
            nutrition:
              ctx?.nutrition ??
              (i.packagingSnapshot ? nutritionFromPackagingSnapshot(i.packagingSnapshot) : null),
            imageKeys: ctx?.imageKeys ?? {
              frontKey: i.packagingSnapshot?.frontImageKey,
              nutritionKey: i.packagingSnapshot?.nutritionImageKey,
            },
            timestamp: i.timestamp,
          }),scanImages:i.scanImages}
        }),
      )
    },
    [replaceDay],
  )

  const startPackagingFlow = useCallback(
    async (
      id: string,
      amountText: string,
      frontRaw: Record<string, unknown>,
      nutritionRaw: Record<string, unknown>,
      addToDatabase: boolean,
      imagePayloads?: {
        front: { mimeType: string; base64: string }
        nutrition: { mimeType: string; base64: string }
      },
      preexistingImageKeys?: { frontKey?: string; nutritionKey?: string },
    ) => {
      const controller = new AbortController()
      processingRefs.current[id] = controller
      let imageKeys = preexistingImageKeys
      let frontParsed: { name: string; emoji: string } | null = null
      let nutritionParsed: import('./packagingScan').PackagingNutritionData | null = null
      try {
        const original=logsRef.current[dateKey]?.find(i=>i.id===id)
        if(original) await persistDiaryEntry(dateKey,original)
        if (controller.signal.aborted) return

        if (!imageKeys?.frontKey && imagePayloads) {
          try {
            imageKeys = await uploadPackagingScanImages({
              itemId: id,
              front: imagePayloads.front,
              nutrition: imagePayloads.nutrition,
            })
          } catch {
            /* upload best-effort — still keep going so the diary shows the error */
          }
        }

        frontParsed = parsePackagingFront(frontRaw)
        nutritionParsed = parsePackagingNutrition(nutritionRaw)
        try {
          const { item, libraryFood } = buildPackagingDayItem({
            id,
            amountText,
            front: frontParsed,
            nutrition: nutritionParsed,
            addToDatabase,
            imageKeys,
            timestamp: original?.timestamp,
          })
          if (libraryFood) {
            const existing = findMatchingLibraryFood(customFoodsRef.current, libraryFood)
            if (existing) item.libraryFoodId = existing.id
            const nextFoods = existing ? customFoodsRef.current : [...customFoodsRef.current, libraryFood]
            customFoodsRef.current = nextFoods
            onSaveFoods(nextFoods)
          }
          await persistDiaryEntry(dateKey,item)
          void removeMediaDraft(getApiProfile() ?? '',id).catch(()=>undefined)
          if (controller.signal.aborted) return
          replaceDay((prev) => prev.map((i) => (i.id === id ? item : i)))
          scrollDietListToTop()
        } catch (e) {
          if (e instanceof PackagingResolveError) {
            if (controller.signal.aborted) return
            replaceDay((prev) =>
              prev.map((i) => (i.id === id ? buildPackagingAskItem({ id, error: e, imageKeys, timestamp: i.timestamp }) : i)),
            )
            return
          }
          throw e
        }
      } catch (e) {
        if (controller.signal.aborted) return
        const msg = e instanceof Error ? e.message : 'Packaging scan failed'
        failPackagingItem(id, msg, {
          amountText,
          front: frontParsed,
          nutrition: nutritionParsed,
          imageKeys,
        })
      } finally {
        delete processingRefs.current[id]
      }
    },
    [dateKey,failPackagingItem, onSaveFoods, replaceDay, scrollDietListToTop],
  )

  const retryPackagingFromSnapshot = useCallback(
    (id: string, amountText: string, addToDatabase: boolean) => {
      const existing = (logsRef.current[dateKey] || []).find((i) => i.id === id)
      const snap = existing?.packagingSnapshot
      if (!snap) {
        void startParsingFlow(id, amountText)
        return
      }
      replaceDay((prev) =>
        prev.map((i) =>
          i.id === id
            ? {
                ...i,
                status: 'processing_cancellable',
                rawText: `Scanning: ${amountText.trim() || '1 serving'}`,
              }
            : i,
        ),
      )
      try {
        const { item, libraryFood } = buildPackagingDayItem({
          id,
          amountText,
          front: frontFromPackagingSnapshot(snap),
          nutrition: nutritionFromPackagingSnapshot(snap),
          addToDatabase,
          timestamp: existing?.timestamp,
          imageKeys: {
            frontKey: snap.frontImageKey,
            nutritionKey: snap.nutritionImageKey,
          },
        })
        if (libraryFood) {
          const existing = findMatchingLibraryFood(customFoodsRef.current, libraryFood)
          if (existing) item.libraryFoodId = existing.id
          const nextFoods = existing ? customFoodsRef.current : [...customFoodsRef.current, libraryFood]
          customFoodsRef.current = nextFoods
          onSaveFoods(nextFoods)
        }
        replaceDay((prev) => prev.map((i) => (i.id === id ? item : i)))
      } catch (e) {
        if (e instanceof PackagingResolveError) {
          replaceDay((prev) =>
            prev.map((i) =>
              i.id === id
                ? buildPackagingAskItem({
                    id,
                    error: e,
                    timestamp: i.timestamp,
                    imageKeys: {
                      frontKey: snap.frontImageKey,
                      nutritionKey: snap.nutritionImageKey,
                    },
                  })
                : i,
            ),
          )
          return
        }
        const msg = e instanceof Error ? e.message : 'Packaging scan failed'
        failPackagingItem(id, msg, {
          amountText,
          front: frontFromPackagingSnapshot(snap),
          nutrition: nutritionFromPackagingSnapshot(snap),
          imageKeys: {
            frontKey: snap.frontImageKey,
            nutritionKey: snap.nutritionImageKey,
          },
        })
      }
    },
    [dateKey, failPackagingItem, onSaveFoods, replaceDay, startParsingFlow],
  )

  const refreshItemMacros = useCallback(
    (item: MacroDayItem) => {
      replaceDay((prev) =>
        prev.map((i) =>
          i.id === item.id
            ? {
                ...i,
                status: 'pending',
                calories: 0,
                protein: 0,
                libraryFoodId: undefined,
                servingType: undefined,
                servingMultiplier: undefined,
                baseCalories: undefined,
                baseProtein: undefined,
                fatSecretResults: undefined,
                macroEstimateSnapshot: undefined,
                estimateError: undefined,
              }
            : i,
        ),
      )
      const day = logsRef.current[dateKey] || []
      const latest = day.find((i) => i.id === item.id) ?? item
      void calculateMacros(latest.id, latest, '', { skipFatSecretFetch: false })
    },
    [calculateMacros, dateKey, replaceDay],
  )

  const statusHealKey = useMemo(
    () =>
      items
        .filter((i) => {
          if (!i.name?.trim()) return false
          if (i.status === 'editing_raw') return true
          return i.status === 'pending' && (Boolean(i.estimateError) || macroDayItemHasStoredMacros(i))
        })
        .map((i) => i.id)
        .sort()
        .join(','),
    [items],
  )

  useEffect(() => {
    if (!statusHealKey) return
    replaceDay((prev) => prev.map((i) => normalizeMacroDayItemStatus(i)))
  }, [statusHealKey, replaceDay])

  const pendingEstimateKey = useMemo(
    () =>
      items
        .filter((i) => macroDayItemNeedsEstimate(i))
        .map((i) => i.id)
        .sort()
        .join(','),
    [items],
  )

  useEffect(() => {
    if (!pendingEstimateKey) return
    const stuck: string[] = []
    for (const id of pendingEstimateKey.split(',')) {
      const item = items.find((i) => i.id === id)
      if (!item) continue
      if (estimatingIdsRef.current.has(id)) continue
      const attempts = estimateAttemptsRef.current.get(id) ?? 0
      if (attempts >= MAX_AUTO_ESTIMATE_ATTEMPTS) {
        stuck.push(id)
        continue
      }
      estimateAttemptsRef.current.set(id, attempts + 1)
      void estimateMacrosForItem(item)
    }
    if (stuck.length > 0) {
      const stuckIds = new Set(stuck)
      replaceDay((prev) =>
        prev.map((i) =>
          stuckIds.has(i.id) && macroDayItemNeedsEstimate(i)
            ? { ...i, status: 'error' as const, estimateError: "Estimate didn't finish — tap Retry." }
            : i,
        ),
      )
    }
  }, [pendingEstimateKey, items, estimateMacrosForItem, replaceDay])

  const resumeVoiceEntry=useCallback(async (id:string,blob?:Blob)=>{
    const profile=getApiProfile()
    if(!profile) return
    const controller=new AbortController()
    abortRef.current=controller
    processingRefs.current[id]=controller
    try {
      if(blob) await saveDurableAudio(profile,id,blob)
      const source=blob ?? await readDurableAudio(profile,id)
      const current=logsRef.current[dateKey]?.find(i=>i.id===id)
      if(!current) return
      const file=source?new File([source],'recording.webm',{type:source.type}):undefined
      const text=await transcribeAudio(file,{diaryEntry:{date:dateKey,item:current},signal:controller.signal})
      if(controller.signal.aborted)return
      void removeMediaDraft(profile,id).catch(()=>undefined)
      if(processingRefs.current[id]===controller)delete processingRefs.current[id]
      replaceDay(prev=>prev.map(i=>i.id===id?{...i,audioPending:false,name:'',status:'processing_cancellable',rawText:text.trim()}:i))
      void startParsingFlow(id,text.trim())
    } catch(error) {
      if(controller.signal.aborted)return
      const message=error instanceof Error?error.message:'Transcription failed. Your recording is saved.'
      replaceDay(prev=>prev.map(i=>i.id===id?{...i,name:'Voice recording',status:'error',audioPending:true,estimateError:message}:i))
    } finally {
      if(abortRef.current===controller)abortRef.current=null
      if(processingRefs.current[id]===controller)delete processingRefs.current[id]
    }
  },[dateKey,replaceDay,startParsingFlow])
  useEffect(()=>{
    const interrupted=items.filter(i=>(i.status==='transcribing' && i.audioPending && !abortRef.current)
      || (i.status==='processing_cancellable' && !i.name?.trim() && !processingRefs.current[i.id] && !scanPreviewsRef.current.has(i.id)))
    if(!interrupted.length) return
    const ids=new Set(interrupted.map(i=>i.id))
    replaceDay(prev=>prev.map(i=>!ids.has(i.id)?i:i.audioPending
      ?{...i,name:'Voice recording',status:'error',estimateError:'Recording saved. Retry transcription.'}
      :i.barcodeValue || i.scanImages ? {...i,status:'error',estimateError:'Processing was interrupted. Your scan is saved; retry it.'}
      :{...i,status:'editing_raw',estimateError:'Processing was interrupted. Your description is saved; retry it.'}))
  },[items,replaceDay])

  const retrySavedPackaging=useCallback(async(item:MacroDayItem)=>{
    const keys=item.scanImages
    if(!keys) return
    const controller=new AbortController()
    processingRefs.current[item.id]=controller
    try {
      const local=await readDurableScan(getApiProfile() ?? '',item.id)
      const [front,nutrition]=local?[local.front,local.nutrition]:await Promise.all([readSavedScanImage(keys.frontKey),readSavedScanImage(keys.nutritionKey)])
      const payload={front:{mimeType:'image/jpeg',base64:front.split(',')[1]!},nutrition:{mimeType:'image/jpeg',base64:nutrition.split(',')[1]!}}
      await persistDiaryEntry(dateKey,item)
      await uploadPackagingScanImages({itemId:item.id,...payload})
      const [f,n]=await Promise.all([aiVisionJson({promptKey:'ANALYZE_FRONT',user:'Analyze this image.',images:[payload.front]}),aiVisionJson({promptKey:'ANALYZE_NUTRITION',user:'Analyze this nutrition facts panel.',images:[payload.nutrition]})])
      if(controller.signal.aborted)return
      await startPackagingFlow(item.id,item.amount || '1 serving',f as Record<string,unknown>,n as Record<string,unknown>,false,undefined,keys)
    }catch(error){failPackagingItem(item.id,error instanceof Error?error.message:'Could not retry saved photos.')}
    finally{if(processingRefs.current[item.id]===controller)delete processingRefs.current[item.id]}
  },[dateKey,failPackagingItem,startPackagingFlow])

  const handleMicToggle = useCallback(async () => {
    if (recording) {
      stopRecording()
      return
    }
    try {
      setCaptureError(null)
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      micStreamRef.current = stream
      const audioCtx = new AudioContext()
      audioCtxRef.current = audioCtx
      micWaveMeterRef.current = createMicWaveMeter()
      micWaveShiftAtRef.current = 0
      setWaveHistory(createMicWaveHistory())

      const source = audioCtx.createMediaStreamSource(stream)
      const highpass = audioCtx.createBiquadFilter()
      highpass.type = 'highpass'
      highpass.frequency.value = 140
      highpass.Q.value = 0.75
      const lowpass = audioCtx.createBiquadFilter()
      lowpass.type = 'lowpass'
      lowpass.frequency.value = 3200
      lowpass.Q.value = 0.75

      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.68
      source.connect(highpass)
      highpass.connect(lowpass)
      lowpass.connect(analyser)

      const tick = () => {
        const now = performance.now()
        const level = measureMicWaveLevel(analyser, audioCtx.sampleRate, micWaveMeterRef.current)
        if (now - micWaveShiftAtRef.current >= MIC_WAVE_SHIFT_MS) {
          micWaveShiftAtRef.current = now
          setWaveHistory((prev) => advanceMicWaveHistory(prev, level))
        }
        rafRef.current = requestAnimationFrame(tick)
      }
      tick()
      const recorderMime = preferredRecorderMimeType()
      const rec = recorderMime ? new MediaRecorder(stream, { mimeType: recorderMime }) : new MediaRecorder(stream)
      mediaRecorderRef.current = rec
      const chunks: Blob[] = []
      rec.ondataavailable = (e) => chunks.push(e.data)
      rec.onstop = async () => {
        const recordedAt = Date.now()
        releaseMicHardware()
        setWaveHistory(createMicWaveHistory())
        const tempId = crypto.randomUUID()
        const mime = rec.mimeType || recorderMime || 'audio/webm'
        const blob = new Blob(chunks, { type: mime })
        try{
          const profile=getApiProfile()
          if(!profile)throw new Error('Select a profile before recording.')
          await checkRecording(blob)
          await enqueueVoice(profile,dateKey,tempId,blob,recordedAt)
          scrollDietListToTop()
        }catch(error){setCaptureError(error instanceof Error?error.message:'Recording could not be saved. Keep the app open.') }
      }
      rec.start()
      setRecording(true)
      clearRecordingLimitTimer()
      recordingLimitTimerRef.current = setTimeout(() => stopRecording(), MAX_RECORDING_MS)
    } catch {
      releaseMicHardware()
      setCaptureError('Could not start the microphone. Check microphone access and try again.')
    }
  }, [
    dateKey,
    clearRecordingLimitTimer,
    recording,
    releaseMicHardware,
    enqueueVoice,
    scrollDietListToTop,
    stopRecording,
  ])

  const handleSend = useCallback(async () => {
    const isQuickReady = quickScan.isOpen && quickScan.frontPreview && quickScan.nutritionPreview
    if (!inputText.trim() && !isQuickReady) return
    const text = inputText.trim() || '1 serving'
    const quickWasOpen = quickScan.isOpen
    const hadQuickMedia = Boolean(quickScan.frontPreview || quickScan.nutritionPreview)
    const addToDatabase = quickScan.addToDatabase
    const capturedFrontPreview = quickScan.frontPreview
    const capturedNutritionPreview = quickScan.nutritionPreview
    const packagingAttempt = quickWasOpen && hadQuickMedia
    setInputText('')
    const fp = frontPromiseRef.current
    const np = nutritionPromiseRef.current
    if (quickWasOpen && hadQuickMedia) {
      setQuickScan({
        ...EMPTY_QUICK_SCAN,
        addToDatabase,
      })
      frontPromiseRef.current = null
      nutritionPromiseRef.current = null
    }
    const tempId = crypto.randomUUID()
    if (capturedFrontPreview && capturedNutritionPreview) {
      scanPreviewsRef.current.set(tempId, { front: capturedFrontPreview, nutrition: capturedNutritionPreview })
    }

    if (packagingAttempt) {
      const logText = `Scanning: ${text}`
      replaceDay((prev) => [
        ...prev,
        {
          id: tempId,
          status: 'processing_cancellable',
          rawText: logText,
          scanImages:{frontKey:`${getApiProfile()}/${tempId}/front.jpg`,nutritionKey:`${getApiProfile()}/${tempId}/nutrition.jpg`},
          timestamp: Date.now(),
          name: '',
          amount: text,
        },
      ])
      scrollDietListToTop()

      if (!capturedFrontPreview || !capturedNutritionPreview || !fp || !np) {
        failPackagingItem(tempId, 'Capture both front and nutrition photos before sending')
        return
      }

      void (async () => {
        const profile=getApiProfile()
        const original=logsRef.current[dateKey]?.find(i=>i.id===tempId)
        if(profile && original) await saveScanDraft(profile,{date:dateKey,item:original},{front:capturedFrontPreview,nutrition:capturedNutritionPreview})
        if(original) await persistDiaryEntry(dateKey,original)
        const frontB64 = capturedFrontPreview.split(',')[1]
        const nutritionB64 = capturedNutritionPreview.split(',')[1]
        const imagePayloads =
          frontB64 && nutritionB64
            ? {
                front: { mimeType: 'image/jpeg' as const, base64: frontB64 },
                nutrition: { mimeType: 'image/jpeg' as const, base64: nutritionB64 },
              }
            : undefined

        // Upload photos before awaiting vision so network/vision failures still keep keys.
        let imageKeys: { frontKey?: string; nutritionKey?: string } | undefined
        if (imagePayloads) {
          try {
            imageKeys = await uploadPackagingScanImages({
              itemId: tempId,
              front: imagePayloads.front,
              nutrition: imagePayloads.nutrition,
            })
          } catch {
            /* best-effort */
          }
        }

        try {
          const [fData, nData] = await Promise.all([fp, np])
          await startPackagingFlow(
            tempId,
            text,
            fData as Record<string, unknown>,
            nData as Record<string, unknown>,
            addToDatabase,
            imageKeys?.frontKey && imageKeys?.nutritionKey ? undefined : imagePayloads,
            imageKeys,
          )
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Packaging scan failed'
          failPackagingItem(tempId, msg, { amountText: text, imageKeys })
        }
      })().catch(error=>failPackagingItem(tempId,error instanceof Error?error.message:'Scan could not be saved.'))
      return
    }

    replaceDay((prev) => [
      ...prev,
      {
        id: tempId,
        status: 'processing_cancellable',
        rawText: text,
        timestamp: Date.now(),
        name: '',
        amount: '',
      },
    ])
    scrollDietListToTop()
    void startParsingFlow(tempId, text)
  }, [
    dateKey,
    failPackagingItem,
    inputText,
    quickScan,
    replaceDay,
    scrollDietListToTop,
    startPackagingFlow,
    startParsingFlow,
  ])

  const handleQuickCapture = useCallback((kind: 'front' | 'nutrition', dataUrl: string) => {
    const base64 = dataUrl.split(',')[1]
    const payload = { mimeType: 'image/jpeg', base64 }
    if (kind === 'front') {
      setQuickScan((p) => ({ ...p, frontPreview: dataUrl, frontStatus: 'processing' }))
      const p = aiVisionJson({
        promptKey: 'ANALYZE_FRONT',
        user: 'Analyze this image.',
        images: [payload],
      }).then((r) => r as Record<string, unknown>)
      frontPromiseRef.current = p
      p.then((data) => setQuickScan((q) => ({ ...q, frontStatus: 'done', frontData: data }))).catch(() =>
        setQuickScan((q) => ({ ...q, frontStatus: 'error' })),
      )
    } else {
      setQuickScan((p) => ({ ...p, nutritionPreview: dataUrl, nutritionStatus: 'processing' }))
      const p = aiVisionJson({
        promptKey: 'ANALYZE_NUTRITION',
        user: 'Analyze this nutrition facts panel.',
        images: [payload],
      }).then((r) => r as Record<string, unknown>)
      nutritionPromiseRef.current = p
      p.then((data) => setQuickScan((q) => ({ ...q, nutritionStatus: 'done', nutritionData: data }))).catch(() =>
        setQuickScan((q) => ({ ...q, nutritionStatus: 'error' })),
      )
    }
  }, [])

  const handleClearQuickCapture = useCallback((kind: 'front' | 'nutrition') => {
    if (kind === 'front') {
      frontPromiseRef.current = null
      setQuickScan((p) => ({ ...p, frontPreview: null, frontStatus: 'idle', frontData: null }))
    } else {
      nutritionPromiseRef.current = null
      setQuickScan((p) => ({ ...p, nutritionPreview: null, nutritionStatus: 'idle', nutritionData: null }))
    }
  }, [])

  const handleBarcodeDetected = useCallback(
    (rawBarcode: string, existingId?:string) => {
      const existingItem=existingId?logsRef.current[dateKey]?.find(i=>i.id===existingId):undefined
      const amount = existingItem?.amount || inputText.trim() || '1 serving'
      const addToDatabase = quickScanRef.current.addToDatabase
      setInputText('')
      setQuickScan({ ...EMPTY_QUICK_SCAN, addToDatabase })
      frontPromiseRef.current = null
      nutritionPromiseRef.current = null

      const tempId = existingId ?? crypto.randomUUID()
      const timestamp = existingItem?.timestamp ?? Date.now()
      const controller = new AbortController()
      processingRefs.current[tempId] = controller

      replaceDay((prev) => [
        ...prev.filter(i=>i.id!==tempId),
        {
          id: tempId,
          status: 'processing_cancellable',
          barcodeLookup: true,
          barcodeValue:rawBarcode,
          name: '',
          amount,
          rawText: '',
          timestamp,
        },
      ])
      scrollDietListToTop()

      void (async () => {
        try {
          const original=logsRef.current[dateKey]?.find(i=>i.id===tempId)
          if(original) await persistDiaryEntry(dateKey,original)
          const { food, name: barcodeName, emoji: barcodeEmoji } = await fatSecretBarcodeLookup(rawBarcode)
          if (controller.signal.aborted) return

          const defaultServing = food.servings.find((s) => s.isDefault) ?? food.servings[0]
          if (!defaultServing) throw new Error('Product not found')

          const servingIndex = food.servings.indexOf(defaultServing) + 1
          const mult = 1
          const scaled = scaleFatSecretServing(defaultServing, mult)
          const def = parseServingDefinition(defaultServing.description)
          const fatSecretName = food.brandName ? `${food.brandName} ${food.name}`.trim() : food.name
          const barcodeLabel = normalizeDiaryLabel({
            name: barcodeName,
            emoji: barcodeEmoji,
            fallbackName: fatSecretName,
          })
          const displayName = barcodeLabel.name
          const emoji = barcodeLabel.emoji

          let libraryFoodId: string | undefined
          if (addToDatabase) {
            const libItem: MacroCustomFood = {
              id: crypto.randomUUID(),
              name: displayName,
              sourceFoodId: food.foodId,
              emoji,
              baseAmount: defaultServing.description,
              calories: defaultServing.calories,
              protein: defaultServing.protein,
              fat: 0,
              carbs: 0,
              createdAt: Date.now(),
            }
            const existing = findMatchingLibraryFood(customFoodsRef.current, libItem)
            const nextFoods = existing ? customFoodsRef.current : [...customFoodsRef.current, libItem]
            customFoodsRef.current = nextFoods
            onSaveFoods(nextFoods)
            libraryFoodId = existing?.id ?? libItem.id
          }

          const completed:MacroDayItem={
                    id: tempId,
                    status: 'ready',
                    name: displayName,
                    emoji,
                    amount,
                    calories: scaled.calories,
                    protein: scaled.protein,
                    servingType: def.label,
                    servingSize: def.servingSize,
                    servingUnit: def.servingUnit,
                    servingMultiplier: mult,
                    baseCalories: defaultServing.calories,
                    baseProtein: defaultServing.protein,
                    fatSecretResults: [food],
                    fromBarcode: true,
                    barcodeValue:rawBarcode,
                    macroEstimateSnapshot: {
                      fatSecretIndex: 1,
                      servingIndex,
                      multiplier: mult,
                    },
                    libraryFoodId,
                    timestamp,
                  }
          await persistDiaryEntry(dateKey,completed)
          if(controller.signal.aborted)return
          replaceDay(prev=>prev.map(i=>i.id===tempId?completed:i))
        } catch (e) {
          if (controller.signal.aborted) return
          const msg = e instanceof Error ? e.message : 'Barcode lookup failed'
          const notFound = /product not found|\berror 211\b|\b211:/i.test(msg)
          replaceDay((prev) =>
            prev.map((i) =>
              i.id !== tempId
                ? i
                : {
                    ...i,
                    status: 'editing_raw',
                    barcodeLookup: undefined,
                    rawText: notFound ? 'Product not found' : msg,
                    name: '',
                  },
            ),
          )
        } finally {
          delete processingRefs.current[tempId]
        }
      })()
    },
    [dateKey,inputText, onSaveFoods, replaceDay, scrollDietListToTop],
  )

  const cancelProcessing = useCallback(
    (id: string) => {
      processingRefs.current[id]?.abort()
      delete processingRefs.current[id]
      replaceDay((prev) => prev.map((i) => (i.id === id ? { ...i, status: 'editing_raw', rawText: i.rawText || '' } : i)))
    },
    [replaceDay],
  )

  const updateItem = useCallback(
    (id: string, fields: MacroFoodEditFields) => {
      replaceDay((prev) =>
        prev.map((i) => {
          if (i.id !== id) return i
          const mult =
            typeof fields.servingMultiplier === 'number' && fields.servingMultiplier > 0
              ? fields.servingMultiplier
              : (i.servingMultiplier ?? 1)
          const serving = buildDayItemServingFields(mult, {
            servingType: fields.servingType ?? i.servingType,
            servingSize: fields.servingSize ?? i.servingSize,
            servingUnit: fields.servingUnit ?? i.servingUnit,
          })
          const prevMult = i.servingMultiplier ?? 1
          const servingChanged = mult !== prevMult
          let calories = fields.calories
          let protein = fields.protein
          const canonical = resolveCanonicalBaseMacros(i, customFoodsRef.current)
          let baseCalories = canonical?.baseCalories ?? i.baseCalories
          let baseProtein = canonical?.baseProtein ?? i.baseProtein
          if (servingChanged) {
            if (baseCalories != null) calories = Math.round(baseCalories * mult)
            if (baseProtein != null) protein = Math.round(baseProtein * mult * 10) / 10
          } else {
            baseCalories = calories == null ? undefined : Math.round(calories / mult)
            baseProtein = protein == null ? undefined : Math.round((protein / mult) * 10) / 10
          }
          return {
            ...i,
            emoji: fields.emoji || '🍱',
            name: fields.name,
            userEditedName: i.userEditedName || fields.name.trim() !== (i.name ?? '').trim(),
            ...serving,
            amount:
              i.fromPackagingScan && !servingChanged && i.amount?.trim()
                ? i.amount
                : serving.amount,
            calories,
            protein,
            baseCalories,
            baseProtein,
            macroEstimateSnapshot: !servingChanged && (calories !== i.calories || protein !== i.protein)
              && i.macroEstimateSnapshot?.statedNutritionConflict
              ? { ...i.macroEstimateSnapshot, statedNutritionConflict: undefined }
              : i.macroEstimateSnapshot,
            status: 'ready',
          }
        }),
      )
    },
    [replaceDay],
  )

  const updateLibraryFood = useCallback(
    (id: string, fields: MacroFoodEditFields) => {
      const label = normalizeDiaryLabel({
        name: fields.name,
        emoji: fields.emoji,
        fallbackName: fields.name,
        fallbackEmoji: fields.emoji,
      })
      onSaveFoods(
        customFoodsRef.current.map((f) =>
          f.id === id
            ? {
                ...f,
                emoji: label.emoji,
                name: label.name,
                baseAmount: fields.amount,
                calories: fields.calories ?? 0,
                protein: fields.protein ?? 0,
              }
            : f,
        ),
      )
    },
    [onSaveFoods],
  )

  const removeLibraryFood = useCallback(
    (id: string) => {
      setEditingLibraryFoodId((cur) => (cur === id ? null : cur))
      onSaveFoods(customFoodsRef.current.filter((f) => f.id !== id))
    },
    [onSaveFoods],
  )

  const logLibraryFood = useCallback(
    (libraryFoodId: string, fields: MacroFoodEditFields) => {
      if (!fields.name.trim()) return
      replaceDay((prev) => [...prev, libraryFoodDayItem(libraryFoodId, fields)])
      setInputText('')
      setEditingLibraryFoodId(null)
      scrollDietListToTop()
    },
    [replaceDay, scrollDietListToTop],
  )

  const copySelectedFoodsToToday = () => {
    const latestItems = (logsRef.current[dateKey] ?? []).filter((item) => selectedFoodKeys.has(`day:${item.id}`))
    const latestFoods = customFoodsRef.current.filter((food) => selectedFoodKeys.has(`library:${food.id}`))
    if (!latestItems.every(canCopyDiaryFood)) return
    const copies = [
      ...latestItems.map(copyDiaryFood),
      ...latestFoods.map((food) => libraryFoodDayItem(food.id, libraryFoodToEditFields(food))),
    ]
    if (!copies.length) return
    const today = localDateISO(new Date())
    const next = { ...logsRef.current, [today]: [...(logsRef.current[today] ?? []), ...copies] }
    logsRef.current = next
    onSaveLogs(next)
    deselectFoods()
  }

  const removeVoiceCard = (job:VoiceJob,item:MacroDayItem) => {
    return item.status==='pending' ? takeCard(job,item.id,'delete') : voiceAction(job,'cancel')
  }

  const deleteSelectedFoods = () => {
    for (const item of selectedItems) {
      const job=voiceByCard.get(item.id)
      if(job){void removeVoiceCard(job,item);continue}
      estimateControllersRef.current.get(item.id)?.abort()
      processingRefs.current[item.id]?.abort()
      scanPreviewsRef.current.delete(item.id)
      if (item.status === 'transcribing') abortRef.current?.abort()
    }
    if (selectedItems.some(item=>!voiceByCard.has(item.id))) {
      replaceDay((prev) => prev.filter((item) => !selectedFoodKeys.has(`day:${item.id}`)))
    }
    if (selectedLibraryFoods.length) {
      onSaveFoods(customFoodsRef.current.filter((food) => !selectedFoodKeys.has(`library:${food.id}`)))
    }
    deselectFoods()
  }

  return (
    <div className="grid h-full min-h-0 min-w-0 grid-cols-1 grid-rows-[1fr_auto]" data-macro-diet-page>
      <div className="relative min-h-0 min-w-0">
      <div ref={scrollContainerRef} className="macro-diet-scroll flex h-full min-h-0 flex-col gap-4 overflow-y-auto overscroll-y-contain">
      {captureError && <p role="alert" className="rounded-xl bg-red-500/15 p-3 text-sm text-red-200">{captureError}</p>}
      <StatusDashboard
        consumed={totals.cal}
        goal={goals.calorieGoal}
        proteinConsumed={proteinTrackMode === 'grams' ? totals.pro : proteinPct}
        proteinGoal={proteinTrackMode === 'grams' ? proteinGramsGoal : goals.proteinPctGoal}
        proteinTrackMode={proteinTrackMode}
        proteinCardRef={proteinCardRef}
      />

      <section className="space-y-3">
        {voiceError && <p role="alert">{voiceError}</p>}
        {diaryCards.length === 0 ? (
          <div className="bg-white/5 rounded-[var(--radius-card)] border border-white/5 p-8 text-center">
            <p className="opacity-30 font-bold text-[10px] uppercase tracking-widest text-white">No entries yet</p>
          </div>
        ) : (
          diaryCards.map((item) => {
            const job=voiceByCard.get(item.id)
            const row=(
              <FoodRow
                item={item}
                customFoods={customFoods}
                scrollContainerRef={scrollContainerRef}
                isEditing={editingItemId === item.id && !selectionMode}
                onStartEdit={() => {
                  if(job){
                    void takeCard(job,item.id,'edit').then(id=>{if(id)setEditingItemId(id)})
                    return
                  }
                  setEditingLibraryFoodId(null)
                  estimateControllersRef.current.get(item.id)?.abort()
                  if (item.status === 'pending') {
                    replaceDay((prev) => prev.map((i) => i.id === item.id
                      ? { ...i, status: 'error', estimateError: 'Estimate cancelled — edit this entry or tap Retry.' } : i))
                  }
                  setEditingItemId(item.id)
                }}
                onEndEdit={() => setEditingItemId(null)}
                onRemove={() => {
                  if(!job)removeItem(item.id)
                  else void removeVoiceCard(job,item)
                }}
                onUpdate={(fields) => updateItem(item.id, fields)}
                onReestimate={() => {
                  if(job?.error===SILENT_RECORDING || job?.error===UNCLEAR_RECORDING){
                    if(!recording)void handleMicToggle()
                    return
                  }
                  if(job){void voiceAction(job,'retry');return}
                  if(item.audioPending) void resumeVoiceEntry(item.id)
                  else if(item.barcodeValue && !item.name?.trim()) handleBarcodeDetected(item.barcodeValue,item.id)
                  else if(item.scanImages && !(item.packagingSnapshot?.calories)) void retrySavedPackaging(item)
                  else if(item.packagingSnapshot) retryPackagingFromSnapshot(item.id,item.packagingSnapshot.amountText,false)
                  else refreshItemMacros(item)
                }}
                onSelectFatSecret={(foodIndex) => {
                  const latest = logsRef.current[dateKey]?.find((i) => i.id === item.id) ?? item
                  reestimateWithDatabaseMatch(latest, foodIndex)
                }}
                databasePickLoading={databasePickLoadingIds.has(item.id)}
                scanPreviews={scanPreviewsRef.current.get(item.id)}
                onCancelProcessing={() => {
                  if(job){void takeCard(job,item.id,'edit');return}
                  scanPreviewsRef.current.delete(item.id)
                  cancelProcessing(item.id)
                }}
                onReprocess={(raw) => {
                  const latest = logsRef.current[dateKey]?.find((i) => i.id === item.id) ?? item
                  if (latest.packagingSnapshot) {
                    retryPackagingFromSnapshot(item.id, raw, quickScanRef.current.addToDatabase)
                    return
                  }
                  const edited = raw.trim() !== (latest.rawText ?? '').trim()
                  replaceDay((prev) =>
                    prev.map((i) => (i.id === item.id ? { ...i, status: 'processing_cancellable', rawText: raw } : i)),
                  )
                  void startParsingFlow(item.id, raw, { userEditedText: edited })
                }}
                onCancelTranscription={() => {
                  if(job){void voiceAction(job,'cancel');return}
                  abortRef.current?.abort()
                  removeItem(item.id)
                }}
              />
            )
            return (<SelectableFoodCard
              key={item.id}
              name={macroItemDisplayName(item, customFoods) || 'Food entry'}
              selected={selectedFoodKeys.has(`day:${item.id}`)}
              selectionMode={selectionMode}
              editing={editingItemId === item.id && !selectionMode}
              onSelect={() => toggleFoodSelection(`day:${item.id}`)}
              onStartSelection={() => startFoodSelection(`day:${item.id}`)}
            >
              {row}
            </SelectableFoodCard>)
          })
        )}
      </section>

      <section>
        <div className="macro-diet-library-header">
          <div className="macro-diet-library-header-card flex justify-between items-center p-4">
            <h2 className="text-sm font-black text-white tracking-widest uppercase flex items-center gap-2">
              <NotebookText size={16} className="text-emerald-400" /> Food Library
            </h2>
            <button
              type="button"
              onClick={() => setDbModalOpen(true)}
              className="p-2 bg-white/5 rounded-xl text-emerald-400 hover:bg-white/10"
              aria-label="Add food"
            >
              <Plus size={16} strokeWidth={2.5} />
            </button>
          </div>
          <div className="macro-diet-library-bridge" aria-hidden />
        </div>
        <div className="macro-diet-library-body">
          <div className="space-y-3 p-4 pb-6">
          {customFoods.length === 0 ? (
            <p className="text-center text-[10px] font-bold uppercase tracking-widest text-neutral-500 py-4">Library is empty</p>
          ) : visibleCustomFoods.length === 0 ? (
            <p role="status" className="text-center text-[10px] font-bold uppercase tracking-widest text-neutral-500 py-4">No matching foods</p>
          ) : (
            visibleCustomFoods.map((food) => (
            <SelectableFoodCard
              key={food.id}
              name={food.name}
              selected={selectedFoodKeys.has(`library:${food.id}`)}
              selectionMode={selectionMode}
              editing={editingLibraryFoodId === food.id && !selectionMode}
              onSelect={() => toggleFoodSelection(`library:${food.id}`)}
              onStartSelection={() => startFoodSelection(`library:${food.id}`)}
            >
              <LibraryFoodRow
                food={food}
                scrollContainerRef={scrollContainerRef}
                isEditing={editingLibraryFoodId === food.id && !selectionMode}
                onStartEdit={() => {
                  setEditingItemId(null)
                  setEditingLibraryFoodId(food.id)
                }}
                onEndEdit={() => setEditingLibraryFoodId(null)}
                onSave={(fields) => {
                  updateLibraryFood(food.id, fields)
                  setEditingLibraryFoodId(null)
                }}
                onDelete={() => removeLibraryFood(food.id)}
                onLog={(fields) => logLibraryFood(food.id, fields)}
              />
            </SelectableFoodCard>
            ))
          )}
          </div>
        </div>
      </section>
      <div className={`${selectionMode ? 'h-72' : 'h-2'} shrink-0`} aria-hidden />
      </div>{/* end scrollable list */}
      {selectionMode && (
        <FoodSelectionFab count={selectedCount} canCopy={canCopySelection}
          onDeselect={deselectFoods} onCopy={copySelectedFoodsToToday} onDelete={deleteSelectedFoods} />
      )}
      </div>

      <InteractionDock
        inputRef={inputRef}
        inputText={inputText}
        setInputText={setInputText}
        recording={recording}
        waveHistory={waveHistory}
        quickScan={quickScan}
        setQuickScan={setQuickScan}
        onMic={handleMicToggle}
        onSend={handleSend}
        onQuickCapture={handleQuickCapture}
        onClearQuickCapture={handleClearQuickCapture}
        onBarcodeDetected={handleBarcodeDetected}
      />

      {dbModalOpen ? (
        <AppPortal>
          <DatabaseModal
            onClose={() => setDbModalOpen(false)}
            onSave={(entry) => {
              onSaveFoods([...customFoods, { ...entry, id: crypto.randomUUID(), createdAt: Date.now() }])
              setDbModalOpen(false)
              scrollDietListToTop()
            }}
            onSaveAndLog={(entry) => {
              const food: MacroCustomFood = { ...entry, id: crypto.randomUUID(), createdAt: Date.now() }
              onSaveFoods([...customFoods, food])
              logLibraryFood(food.id, libraryFoodToEditFields(food))
              setDbModalOpen(false)
            }}
          />
        </AppPortal>
      ) : null}
    </div>
  )
}

function LibraryFoodRow({
  food,
  scrollContainerRef,
  isEditing,
  onStartEdit,
  onEndEdit,
  onSave,
  onDelete,
  onLog,
}: {
  food: MacroCustomFood
  scrollContainerRef: RefObject<HTMLDivElement | null>
  isEditing: boolean
  onStartEdit: () => void
  onEndEdit: () => void
  onSave: (fields: MacroFoodEditFields) => void
  onDelete: () => void
  onLog: (fields: MacroFoodEditFields) => void
}) {
  const [editData, setEditData] = useState<MacroFoodEditFields>(() => libraryFoodToEditFields(food))
  const editDataRef = useRef(editData)
  const cardRef = useRef<HTMLDivElement>(null)
  const { run: scheduleMacroAutosave, cancel: cancelMacroAutosave } = useDebouncedCallback(
    (fields: MacroFoodEditFields) => onSave(fields),
    MACRO_FIELD_AUTOSAVE_MS,
  )

  useScrollIntoViewWithin(isEditing, cardRef, scrollContainerRef)

  useEffect(() => {
    if (!isEditing) {
      cancelMacroAutosave()
      const fields = libraryFoodToEditFields(food)
      editDataRef.current = fields
      setEditData(fields)
    }
  }, [food, isEditing, cancelMacroAutosave])

  useEffect(() => {
    if (!isEditing) return
    const fields = libraryFoodToEditFields(food)
    editDataRef.current = fields
    setEditData(fields)
  }, [isEditing, food.id])

  const handleEditChange = (fields: MacroFoodEditFields) => {
    const macroChanged = shouldAutosaveMacroFields(editDataRef.current, fields, 'library')
    editDataRef.current = fields
    setEditData(fields)
    if (macroChanged) scheduleMacroAutosave(fields)
  }

  if (isEditing) {
    return (
      <div ref={cardRef}>
        <MacroFoodEditCard
        fieldId={`library-${food.id}`}
        toolbar="library"
        data={editData}
        onChange={handleEditChange}
        onReset={() => {
          const fields = libraryFoodToEditFields(food)
          editDataRef.current = fields
          setEditData(fields)
        }}
        onDelete={() => {
          onDelete()
          onEndEdit()
        }}
        onSave={() => {
          cancelMacroAutosave()
          onSave(editDataRef.current)
          onEndEdit()
        }}
        onLog={() => onLog(editDataRef.current)}
        saveDisabled={!editData.name.trim()}
      />
      </div>
    )
  }

  return (
    <MacroFoodViewCard
      emoji={food.emoji}
      name={food.name}
      amount={food.baseAmount || ''}
      preciseNutrition
      calories={food.calories}
      protein={food.protein}
      onClick={onStartEdit}
    />
  )
}

function FoodRow({
  item,
  customFoods,
  scrollContainerRef,
  isEditing,
  onStartEdit,
  onEndEdit,
  onRemove,
  onUpdate,
  onReestimate,
  onSelectFatSecret,
  databasePickLoading = false,
  scanPreviews,
  onCancelProcessing,
  onReprocess,
  onCancelTranscription,
}: {
  item: MacroDayItem
  customFoods: MacroCustomFood[]
  scrollContainerRef: RefObject<HTMLDivElement | null>
  isEditing: boolean
  onStartEdit: () => void
  onEndEdit: () => void
  onRemove: () => void
  onUpdate: (fields: MacroFoodEditFields) => void
  onReestimate: () => void
  onSelectFatSecret: (foodIndex: number | null) => void
  databasePickLoading?: boolean
  scanPreviews?: { front: string; nutrition: string }
  onCancelProcessing: () => void
  onReprocess: (raw: string) => void
  onCancelTranscription: () => void
}) {
  const [editData, setEditData] = useState<MacroFoodEditFields>(() => itemToEditFields(item, customFoods))
  const editDataRef = useRef(editData)
  const [tempRaw, setTempRaw] = useState(item.rawText || '')
  const [infoExpanded, setInfoExpanded] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const { run: scheduleMacroAutosave, cancel: cancelMacroAutosave } = useDebouncedCallback(
    (fields: MacroFoodEditFields) => onUpdate(fields),
    MACRO_FIELD_AUTOSAVE_MS,
  )

  useScrollIntoViewWithin(isEditing, cardRef, scrollContainerRef, [infoExpanded])

  useEffect(() => {
    if (!isEditing) {
      cancelMacroAutosave()
      const fields = itemToEditFields(item, customFoods)
      editDataRef.current = fields
      setEditData(fields)
      setInfoExpanded(false)
    }
    setTempRaw(item.rawText || '')
  }, [item, isEditing, cancelMacroAutosave, customFoods])

  useEffect(() => {
    if (!isEditing) return
    const fields = itemToEditFields(item, customFoods)
    editDataRef.current = fields
    setEditData(fields)
  }, [isEditing, item.id, customFoods])

  const wasPendingRef = useRef(item.status === 'pending')
  const wasDatabasePickRef = useRef(databasePickLoading)
  useEffect(() => {
    if (!isEditing) {
      wasPendingRef.current = item.status === 'pending'
      wasDatabasePickRef.current = databasePickLoading
      return
    }
    const wasPending = wasPendingRef.current
    wasPendingRef.current = item.status === 'pending'
    const wasDatabasePick = wasDatabasePickRef.current
    wasDatabasePickRef.current = databasePickLoading
    if ((wasPending && item.status === 'ready') || (wasDatabasePick && !databasePickLoading)) {
      const fields = itemToEditFields(item, customFoods)
      editDataRef.current = fields
      setEditData(fields)
    }
  }, [
    isEditing,
    databasePickLoading,
    customFoods,
    item.status,
    item.calories,
    item.protein,
    item.servingType,
    item.servingSize,
    item.servingUnit,
    item.servingMultiplier,
    item.amount,
    item.macroEstimateSnapshot,
  ])

  useEffect(() => {
    if (databasePickLoading) cancelMacroAutosave()
  }, [databasePickLoading, cancelMacroAutosave])

  const endEdit = () => {
    setInfoExpanded(false)
    onEndEdit()
  }

  if (item.status === 'transcribing') {
    return (
      <div className="bg-white/5 p-4 rounded-[var(--radius-card)] border border-white/5 flex items-center gap-4 animate-pulse">
        <div className="w-10 h-10 bg-white/10 rounded-xl flex items-center justify-center shrink-0 opacity-60">
          <Mic className="text-emerald-500" size={20} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-bold text-white/50 text-sm truncate">Transcribing...</p>
        </div>
        <button type="button" onClick={onCancelTranscription} className="p-2 text-white opacity-40 hover:opacity-100 hover:text-red-400 shrink-0 transition-opacity">
          <X size={18} strokeWidth={2.5} />
        </button>
      </div>
    )
  }

  if (item.status === 'processing_cancellable') {
    const isBarcode = Boolean(item.barcodeLookup)
    const barcodeComplete = isBarcode && Boolean(item.name?.trim())
    if (!barcodeComplete) {
      return (
        <button
          type="button"
          onClick={onCancelProcessing}
          className="bg-white/5 p-4 rounded-[var(--radius-card)] border border-emerald-500/30 w-full text-left flex items-center gap-4"
        >
          {scanPreviews ? (
            <div className="flex gap-1.5 shrink-0">
              <img src={scanPreviews.front} alt="" className="w-12 h-12 rounded-xl object-cover opacity-80" />
              <img src={scanPreviews.nutrition} alt="" className="w-12 h-12 rounded-xl object-cover opacity-80" />
            </div>
          ) : (
            <Loader2 className="animate-spin text-emerald-500 shrink-0" size={20} />
          )}
          <div className="flex-1 min-w-0">
            {isBarcode ? (
              <>
                <p className="font-bold text-white text-sm">Looking up product…</p>
                <p className="text-[10px] font-black text-emerald-400 uppercase tracking-widest mt-1">
                  Tap to cancel
                </p>
              </>
            ) : (
              <>
                <p className="font-bold text-white text-sm line-clamp-2">&quot;{item.rawText}&quot;</p>
                <p className="text-[10px] font-black text-emerald-400 uppercase tracking-widest mt-1">
                  {scanPreviews ? (
                    <span className="flex items-center gap-1">
                      <Loader2 className="animate-spin inline-block" size={9} />
                      Analyzing… Tap to edit
                    </span>
                  ) : (
                    'Processing… Tap to edit'
                  )}
                </p>
              </>
            )}
          </div>
          <span className="text-white opacity-50 shrink-0">
            <Pencil size={12} />
          </span>
        </button>
      )
    }
  }

  if (item.status === 'pending' && !isEditing) {
    return (
      <div className="bg-white/5 p-4 rounded-[var(--radius-card)] border border-white/10 flex items-center gap-3">
        <button type="button" onClick={onStartEdit} className="flex flex-1 min-w-0 items-center gap-3 text-left">
          <Loader2 className="animate-spin text-emerald-500 shrink-0" size={20} />
          <span className="min-w-0">
            <span className="block font-bold text-white text-sm truncate">{item.emoji} {item.name}</span>
            <span className="block text-xs text-white/60">{macroItemServingFields(item).amount} · Estimating… Tap to edit</span>
          </span>
        </button>
        <button type="button" onClick={onRemove} aria-label="Delete food entry" className="p-2 text-red-400 hover:bg-red-400/10 rounded-lg">
          <Trash2 size={18} />
        </button>
      </div>
    )
  }

  if (item.status === 'error' && !isEditing) {
    return (
      <div className="bg-white/5 p-4 rounded-[var(--radius-card)] border border-red-500/40 flex flex-col gap-3">
        <div className="flex items-start gap-3">
          <AlertCircle className="text-red-400 shrink-0 mt-0.5" size={18} />
          <div className="min-w-0 flex-1">
            <p className="font-bold text-white text-sm truncate">
              {item.emoji ? `${item.emoji} ` : ''}
              {item.name || 'Food'}
            </p>
            <p className="text-red-300/90 text-xs mt-1 break-words whitespace-pre-wrap">
              {item.estimateError || 'Macro estimate failed'}
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onRemove} className="p-2 text-red-400 hover:bg-red-400/10 rounded-lg">
            <Trash2 size={16} />
          </button>
          <button
            type="button"
            onClick={onReestimate}
            className="px-4 py-2 bg-emerald-600 text-white text-xs font-black uppercase rounded-lg"
          >
            Retry
          </button>
        </div>
      </div>
    )
  }

  if (item.status === 'editing_raw' && !item.name?.trim()) {
    return (
      <div className="bg-white/5 p-4 rounded-[var(--radius-card)] border border-white/20 flex flex-col gap-3">
        {item.estimateError ? (
          <p className="text-red-300/90 text-xs break-words whitespace-pre-wrap">{item.estimateError}</p>
        ) : null}
        <textarea
          value={tempRaw}
          onChange={(e) => setTempRaw(e.target.value)}
          className="w-full bg-black/50 text-white font-medium text-sm p-3 rounded-xl resize-none outline-none focus:ring-1 focus:ring-emerald-500"
          rows={2}
        />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onRemove} className="p-2 text-red-400 hover:bg-red-400/10 rounded-lg">
            <Trash2 size={16} />
          </button>
          <button
            type="button"
            disabled={!tempRaw.trim()}
            onClick={() => onReprocess(tempRaw.trim())}
            className="px-4 py-2 bg-emerald-600 text-white text-xs font-black uppercase rounded-lg disabled:opacity-50"
          >
            Process
          </button>
        </div>
      </div>
    )
  }
  const handleEditChange = (fields: MacroFoodEditFields) => {
    const next = applyDayMacroEditChange(item, editDataRef.current, fields, customFoods)
    const macroChanged = shouldAutosaveMacroFields(editDataRef.current, next, 'day')
    editDataRef.current = next
    setEditData(next)
    if (macroChanged) scheduleMacroAutosave(next)
  }

  if (isEditing) {
    return (
      <div ref={cardRef}>
        <MacroFoodEditCard
          fieldId={item.id}
          toolbar="day"
          data={editData}
          onChange={handleEditChange}
          showAudit
          infoExpanded={infoExpanded}
          onInfoToggle={() => setInfoExpanded((v) => !v)}
          audit={macroItemAuditTrail(item)}
          auditCustomFoods={customFoods}
          fatSecretResults={item.fatSecretResults}
          selectedFatSecretIndex={macroEstimateFatSecretIndex(item.macroEstimateSnapshot)}
          fatSecretSelecting={databasePickLoading}
          onSelectFatSecret={isBarcodeFatSecretItem(item) ? undefined : onSelectFatSecret}
          scrollContainerRef={scrollContainerRef}
          onReset={() => {
            endEdit()
            onReestimate()
          }}
          onDelete={() => {
            onRemove()
            endEdit()
          }}
          onSave={() => {
            cancelMacroAutosave()
            onUpdate(editDataRef.current)
            endEdit()
          }}
          saveDisabled={!editData.name.trim()}
        />
      </div>
    )
  }

  return (
    <MacroFoodViewCard
      emoji={macroItemDisplayEmoji(item, customFoods)}
      name={macroItemDisplayName(item, customFoods)}
      amount={macroItemServingFields(item).amount}
      calories={item.calories}
      protein={item.protein}
      nutritionConflict={item.macroEstimateSnapshot?.statedNutritionConflict}
      pending={item.status === 'pending'}
      onClick={onStartEdit}
    />
  )
}

function InteractionDock({
  inputRef,
  inputText,
  setInputText,
  recording,
  waveHistory,
  quickScan,
  setQuickScan,
  onMic,
  onSend,
  onQuickCapture,
  onClearQuickCapture,
  onBarcodeDetected,
}: {
  inputRef: React.RefObject<HTMLTextAreaElement>
  inputText: string
  setInputText: (s: string) => void
  recording: boolean
  waveHistory: number[]
  quickScan: QuickScanState
  setQuickScan: React.Dispatch<React.SetStateAction<QuickScanState>>
  onMic: () => void
  onSend: () => void
  onQuickCapture: (kind: 'front' | 'nutrition', dataUrl: string) => void
  onClearQuickCapture: (kind: 'front' | 'nutrition') => void
  onBarcodeDetected: (barcode: string) => void
}) {
  const isQuickReady = quickScan.isOpen && quickScan.frontPreview && quickScan.nutritionPreview
  /** Mic when idle; send (arrow) when there is text, quick-scan is ready, or actively recording — tap send to stop mic and transcribe. */
  const showSend = Boolean(inputText.trim() || isQuickReady || recording)

  return (
    <div
      data-macro-diet-dock
      className="relative z-20 shrink-0 pointer-events-none pb-[calc(var(--app-nav-offset)+0.5rem)]"
    >
      <div
        data-macro-diet-gradient
        className="pointer-events-none absolute inset-x-0 bottom-full h-6 bg-gradient-to-t from-black/80 to-transparent"
        aria-hidden
      />
      <div className="relative flex w-full flex-col gap-3 pt-2 pointer-events-auto">
        {quickScan.isOpen && (
          <QuickScanPanel
            addToDatabase={quickScan.addToDatabase}
            frontPreview={quickScan.frontPreview}
            nutritionPreview={quickScan.nutritionPreview}
            frontStatus={quickScan.frontStatus}
            nutritionStatus={quickScan.nutritionStatus}
            onToggleLibrary={() => setQuickScan((p) => ({ ...p, addToDatabase: !p.addToDatabase }))}
            onCapture={onQuickCapture}
            onClearCapture={onClearQuickCapture}
            onBarcodeDetected={onBarcodeDetected}
          />
        )}
        <div className="flex items-end gap-3 w-full">
          <button
            type="button"
            onPointerDown={() => {
              if (!quickScan.isOpen) prewarmCameraStream()
            }}
            onClick={() =>
              setQuickScan((p) =>
                p.isOpen
                  ? { ...EMPTY_QUICK_SCAN, addToDatabase: p.addToDatabase }
                  : { ...p, isOpen: true },
              )
            }
            className={`w-14 h-14 shrink-0 rounded-full flex items-center justify-center shadow-xl active:scale-95 transition-opacity ${
              quickScan.isOpen
                ? 'bg-emerald-500/20 text-emerald-400 ring-1 ring-emerald-500/50'
                : 'bg-[var(--color-surface)] text-white opacity-40 hover:opacity-100 hover:bg-white/10'
            }`}
          >
            <ScanText size={22} strokeWidth={2.5} />
          </button>
          <div
            className="flex-grow bg-[var(--color-surface)] min-h-[3.5rem] rounded-[var(--radius-card)] flex flex-col justify-center px-4 relative border border-[var(--color-border)] shadow-xl cursor-text"
            onClick={() => inputRef.current?.focus()}
          >
            {recording ? (
              <div className="flex items-center justify-around h-[3.5rem] w-full px-2">
                {waveHistory.map((level, i) => {
                  const height = micWaveBarHeight(level)
                  return (
                    <div
                      key={i}
                      className="w-[3px] bg-white rounded-full transition-[height,opacity] duration-100 ease-linear"
                      style={{
                        height: `${height}px`,
                        opacity: level < 6 ? 0.28 : 0.3 + (level / MIC_WAVE_LEVEL_MAX) * 0.45,
                      }}
                    />
                  )
                })}
              </div>
            ) : (
              <textarea
                ref={inputRef}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.shiftKey) return
                  e.preventDefault()
                  if (recording) onMic()
                  else if (inputText.trim() || isQuickReady) onSend()
                  else onMic()
                }}
                placeholder={
                  quickScan.isOpen ? 'How much? (whole bag, 2 servings…)' : 'What did you eat today?'
                }
                className="w-full bg-transparent text-white font-medium text-base resize-none placeholder:opacity-30 leading-snug outline-none py-3"
                rows={1}
              />
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              if (recording) onMic()
              else if (inputText.trim() || isQuickReady) onSend()
              else onMic()
            }}
            className={`w-14 h-14 shrink-0 rounded-full flex items-center justify-center shadow-xl active:scale-95 transition-opacity ${
              showSend
                ? 'bg-emerald-600 text-white'
                : 'bg-[var(--color-surface)] text-white opacity-40 hover:opacity-100 hover:bg-white/10'
            }`}
          >
            {showSend ? <ArrowUp size={22} strokeWidth={3} /> : <Mic size={22} strokeWidth={2.5} />}
          </button>
        </div>
      </div>
    </div>
  )
}

function AppPortal({ children }: { children: React.ReactNode }) {
  const root = typeof document !== 'undefined' ? document.getElementById('app-root') : null
  return root ? createPortal(children, root) : <>{children}</>
}

const EMPTY_FOOD_ENTRY: Omit<MacroCustomFood, 'id' | 'createdAt'> = {
  name: '',
  emoji: '🍱',
  baseAmount: '',
  calories: 0,
  protein: 0,
  fat: 0,
  carbs: 0,
}

function DatabaseModal({
  onClose,
  onSave,
  onSaveAndLog,
}: {
  onClose: () => void
  onSave: (entry: Omit<MacroCustomFood, 'id' | 'createdAt'>) => void
  onSaveAndLog: (entry: Omit<MacroCustomFood, 'id' | 'createdAt'>) => void
}) {
  const [frontImage, setFrontImage] = useState<{ data: string; mimeType: string; preview: string } | null>(null)
  const [nutritionImage, setNutritionImage] = useState<{ data: string; mimeType: string; preview: string } | null>(null)
  const [analyzingFront, setAnalyzingFront] = useState(false)
  const [analyzingNutrition, setAnalyzingNutrition] = useState(false)
  const [entry, setEntry] = useState<Omit<MacroCustomFood, 'id' | 'createdAt'>>(EMPTY_FOOD_ENTRY)

  useEffect(() => {
    if (!nutritionImage) return
    let cancelled = false
    setAnalyzingNutrition(true)
    void (async () => {
      try {
        const nutData = (await aiVisionJson({
          promptKey: 'ANALYZE_NUTRITION',
          user: 'Analyze nutrition label.',
          images: [{ mimeType: nutritionImage.mimeType, base64: nutritionImage.data }],
        })) as { baseAmount?: string; calories?: number; protein?: number; fat?: number; carbs?: number }
        if (cancelled) return
        setEntry((prev) => ({
          ...prev,
          baseAmount: nutData.baseAmount || prev.baseAmount,
          calories: nutData.calories ?? prev.calories,
          protein: nutData.protein ?? prev.protein,
          fat: nutData.fat ?? prev.fat,
          carbs: nutData.carbs ?? prev.carbs,
        }))
      } finally {
        if (!cancelled) setAnalyzingNutrition(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [nutritionImage])

  useEffect(() => {
    if (!frontImage) return
    let cancelled = false
    setAnalyzingFront(true)
    void (async () => {
      try {
        const frontData = (await aiVisionJson({
          promptKey: 'ANALYZE_FRONT',
          user: 'Analyze front label.',
          images: [{ mimeType: frontImage.mimeType, base64: frontImage.data }],
        })) as { name?: string; emoji?: string }
        if (cancelled) return
        setEntry((prev) => {
          const label = normalizeDiaryLabel({
            name: frontData.name,
            emoji: frontData.emoji,
            fallbackName: prev.name || 'Food',
            fallbackEmoji: prev.emoji,
          })
          return { ...prev, name: label.name, emoji: label.emoji }
        })
      } finally {
        if (!cancelled) setAnalyzingFront(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [frontImage])

  const buildEntry = (): Omit<MacroCustomFood, 'id' | 'createdAt'> => {
    const label = normalizeDiaryLabel({
      name: entry.name,
      emoji: entry.emoji,
      fallbackName: entry.name || 'Food',
      fallbackEmoji: entry.emoji,
    })
    return {
      ...entry,
      name: label.name,
      emoji: label.emoji,
      fat: 0,
      carbs: 0,
    }
  }

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>, setter: (v: { data: string; mimeType: string; preview: string } | null) => void) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    const r = new FileReader()
    r.onloadend = () => {
      const result = r.result as string
      setter({ data: result.split(',')[1], mimeType: f.type, preview: result })
    }
    r.readAsDataURL(f)
  }

  return (
    <div className="fixed inset-0 z-[70] flex flex-col items-center bg-black/90 p-4 backdrop-blur-md overflow-y-auto">
      <div className="w-full max-w-md mt-6 flex justify-between items-center mb-6 shrink-0">
        <h2 className="text-xl font-black text-emerald-400 flex items-center gap-2">
          <Plus size={24} /> Add Food
        </h2>
        <button type="button" onClick={onClose} className="p-2 bg-white/5 rounded-full opacity-40 hover:opacity-100">
          <X size={20} />
        </button>
      </div>
      <div className="w-full max-w-md space-y-4 pb-10">
        <div className="grid grid-cols-2 gap-4">
          <label className="relative flex flex-col items-center justify-center h-32 bg-white/5 border-2 border-dashed border-white/10 rounded-[2rem] cursor-pointer overflow-hidden">
            <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleFile(e, setNutritionImage)} />
            {nutritionImage ? <img src={nutritionImage.preview} alt="" className="absolute inset-0 w-full h-full object-cover opacity-60" /> : (
              <span className="mb-2 flex text-white opacity-30">
                <Camera size={28} />
              </span>
            )}
            <span className="relative z-10 text-[10px] font-black uppercase text-center text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] flex items-center gap-1.5">
              Nutrition
              {analyzingNutrition && <Loader2 size={12} className="animate-spin text-emerald-400" />}
            </span>
          </label>
          <label className="relative flex flex-col items-center justify-center h-32 bg-white/5 border-2 border-dashed border-white/10 rounded-[2rem] cursor-pointer overflow-hidden">
            <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleFile(e, setFrontImage)} />
            {frontImage ? <img src={frontImage.preview} alt="" className="absolute inset-0 w-full h-full object-cover opacity-60" /> : (
              <span className="mb-2 flex text-white opacity-30">
                <Camera size={28} />
              </span>
            )}
            <span className="relative z-10 text-[10px] font-black uppercase text-center text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] flex items-center gap-1.5">
              Front
              {analyzingFront && <Loader2 size={12} className="animate-spin text-emerald-400" />}
            </span>
          </label>
        </div>
        <MacroFoodEditCard
          fieldId="library-add"
          toolbar="library-add"
          data={{
            emoji: entry.emoji || '🍱',
            name: entry.name,
            amount: entry.baseAmount || '',
            servingMultiplier: 1,
            calories: entry.calories,
            protein: entry.protein,
          }}
          onChange={(data) =>
            setEntry({
              ...entry,
              emoji: data.emoji,
              name: data.name,
              baseAmount: data.amount,
              calories: data.calories ?? 0,
              protein: data.protein ?? 0,
              fat: 0,
              carbs: 0,
            })
          }
          onReset={() => {}}
          onDelete={() => {}}
          onSave={() => onSave(buildEntry())}
          onLog={() => onSaveAndLog(buildEntry())}
          saveDisabled={!entry.name.trim()}
        />
      </div>
    </div>
  )
}
