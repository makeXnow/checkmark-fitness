import { entryChanges } from './lib/macroEntryChanges'
import { acknowledgeDurablePending, LocalFoodStorageError, readDurableBootstrap, readDurablePending, readMediaDrafts, saveDurablePending, writeDurableBootstrap } from './lib/durableMacroStore'
import { canResumeRecovery, pendingMacro, rebaseUnsavedMacro, recoveryHasChanges } from './lib/macroRecovery'
import { reconcileFoodLibrary } from './features/macro/foodLibrary'
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Apple,
  ChevronDown,
  ChevronLeft,
  ClipboardList,
  Dumbbell,
  LogOut,
  Menu,
  Notebook,
  Settings as SettingsIcon,
  Settings2,
  Target,
} from 'lucide-react'
import { AppAccentTextButton } from './core/AppAccentTextButton'
import { AppLoadingAnimation } from './core/AppLoadingAnimation'
import { TabPager } from './core/TabPager'
import { getApiProfile } from './core/apiProfile'
import { ApiError, confirmedMacroLogs, applyAppStatePatch, clearLiftAssumption, dismissLiftAssumption, fetchBootstrap, patchAppState, putHabits, putLift, putMacro } from './core/api'
import { normalizeMacroGoals } from './features/macro/macroCalculator'
import { mergeMacroLogs } from './features/macro/macroLib'
import {
  cementHabitsSnapshots,
  cementMacroSnapshots,
  getWeekStartISO,
  recordHabitsGoalChange,
  recordMacroGoalChange,
  resolveHabitsWeekGoals,
  resolveMacroDayTargets,
  type HabitsGoalsBundleData,
  type MacroGoalsBundleData,
} from './lib/goalSnapshots'
import { readBootstrapCache, writeBootstrapCache, writeMacroRecoveryCache, readPendingMacroCache, writePendingMacroCache, readLegacyFoodRecovery } from './lib/bootstrapCache'
import { hydrateBootstrap } from './lib/bootstrapHydrate'
import { queueMacroSave } from './lib/queueMacroSave'
import { preferNewerBootstrapBundles } from './lib/preferNewerBootstrapBundles'
import { LiftTimerHeaderControl } from './features/lift/LiftTimerHeaderControl'
import { useLiftTimer } from './features/lift/useLiftTimer'
import { workoutWithSessionWeight } from './features/lift/plates'
import { computeWeekPercentageRange, getWeekDatesFor } from './features/habits/habitsUi'
import { findDietTargetBandPrompt, type DietTargetBandPrompt } from './features/habits/dietTargetBands'
import {
  clearAppHiddenAt,
  consumePageLoadStaleResume,
  markPageLoadStaleResumeHandled,
  recordAppHiddenAt,
  wasHiddenLongEnough,
} from './lib/appHiddenAt'
import { localDateISO } from './lib/localDate'
import { useMxnAuth } from './lib/MxnAuthGate'
import { scrollAppMainToTop } from './lib/scrollAppMain'
import type {
  AppStateRow,
  BootstrapResponse,
  BottomTab,
  HabitsGoals,
  LiftAssumptionPrompt,
  LiftPayload,
  LiftSubRoute,
  MacroCustomFood,
  MacroDayItem,
  SettingsSection,
} from './types/domain'
import type { DayLog } from './types/domain'

const loadHabitsScreen = () =>
  import('./features/habits/HabitsScreen').then((m) => ({ default: m.HabitsScreen }))
const loadMacroScreen = () =>
  import('./features/macro/MacroScreen').then((m) => ({ default: m.MacroScreen }))
const loadLiftScreen = () =>
  import('./features/lift/LiftScreen').then((m) => ({ default: m.LiftScreen }))

const HabitsScreen = lazy(loadHabitsScreen)
const MacroScreen = lazy(loadMacroScreen)
const LiftScreen = lazy(loadLiftScreen)
const LiftAssumptionModal = lazy(() =>
  import('./features/lift/LiftAssumptionModal').then((m) => ({ default: m.LiftAssumptionModal })),
)
const DietTargetBandModal = lazy(() =>
  import('./features/habits/DietTargetBandModal').then((m) => ({ default: m.DietTargetBandModal })),
)

const TAB_SCREEN_LOADERS: Record<BottomTab, () => Promise<unknown>> = {
  habits: loadHabitsScreen,
  macro: loadMacroScreen,
  lift: loadLiftScreen,
}

function prefetchInactiveTabChunks(active: BottomTab): void {
  const run = () => {
    for (const tab of ['habits', 'macro', 'lift'] as const) {
      if (tab !== active) void TAB_SCREEN_LOADERS[tab]()
    }
  }
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run)
  else setTimeout(run, 1500)
}

function resolveActiveTab(appState: AppStateRow | undefined): BottomTab {
  const tab = appState?.selected_tab
  if (tab === 'macro' || tab === 'lift') return tab
  return 'habits'
}

function AppLoadingScreen() {
  return (
    <div
      className="fixed inset-0 z-[100] flex h-dvh items-center justify-center bg-black"
      role="status"
      aria-live="polite"
      aria-label="Loading"
    >
      <AppLoadingAnimation />
    </div>
  )
}

function parseISODateOnly(iso: string): Date {
  const [y, m, d] = iso.split('-').map((x) => parseInt(x, 10))
  return new Date(y, m - 1, d)
}

/** Set to `true` to show the slide-out menu (hamburger) trigger in the header again. */
const SHOW_HAMBURGER_MENU = false

function bottomNavButtonClass(active: boolean): string {
  return `p-2.5 rounded-xl transition-colors duration-200 active:scale-95 ${
    active
      ? 'text-emerald-400 bg-emerald-500/10'
      : 'text-neutral-500 hover:text-neutral-300 hover:bg-neutral-800/50'
  }`
}

export default function App() {
  const { enabled: authEnabled, signOut } = useMxnAuth()
  const [boot, setBoot] = useState<BootstrapResponse | null>(null)
  const bootRef = useRef<BootstrapResponse | null>(null)
  bootRef.current = boot
  const [uiReady, setUiReady] = useState(false)
  const [loadingVisible, setLoadingVisible] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [outboxReady,setOutboxReady]=useState(false)
  const autoSyncAllowedRef=useRef(true)
  const flushingMacroRef=useRef(false)
  const [macroSaveBusy, setMacroSaveBusy] = useState(false)
  const [macroRecoveryAvailable, setMacroRecoveryAvailable] = useState(false)
  const [macroSaveCritical,setMacroSaveCritical]=useState(false)
  const [macroSaveNotice, setMacroSaveNotice] = useState<string | null>(null)
  const [liftAssumptionPrompt, setLiftAssumptionPrompt] = useState<LiftAssumptionPrompt | null>(null)
  const [liftAssumptionBusy, setLiftAssumptionBusy] = useState(false)
  const [dietPrompt, setDietPrompt] = useState<DietTargetBandPrompt | null>(null)
  const [dietPromptBusy, setDietPromptBusy] = useState(false)
  const [dietPromptError, setDietPromptError] = useState<string | null>(null)
  const [habitsLoaded, setHabitsLoaded] = useState(false)

  const habitsSaveSeq = useRef(Promise.resolve())
  const macroSaveSeq = useRef(Promise.resolve())
  const pendingMacroRef = useRef<BootstrapResponse['macro'] | null>(null)
  const macroSaveGeneration = useRef(0)
  const macroEditVersion = useRef(0)
  const macroRefreshingRef = useRef(false)
  const liftSaveSeq = useRef(Promise.resolve())

  const cacheBootSnapshot = useCallback(() => {
    const profile = getApiProfile()
    const snap = bootRef.current
    if (profile && snap) {
      writeBootstrapCache(profile, snap)
      void writeDurableBootstrap(profile,snap).catch(()=>undefined)
    }
  }, [])

  const acknowledgeMacroSave = useCallback((macro: BootstrapResponse['macro'], updatedAt: number) => {
    const cur = bootRef.current
    if (!cur || (cur.macro !== macro && !pendingMacroRef.current)) return
    const next = { ...cur, macro: { ...cur.macro, updatedAt } }
    if (pendingMacroRef.current) pendingMacroRef.current = next.macro
    bootRef.current = next
    setBoot(next)
    cacheBootSnapshot()
  }, [cacheBootSnapshot])

  const refreshMacroAfterFailedSave = useCallback(async (cause: unknown) => {
    autoSyncAllowedRef.current=!(cause instanceof ApiError && cause.status===409)
    macroSaveGeneration.current += 1
    macroRefreshingRef.current = true
    const profile = getApiProfile()
    const unsaved = bootRef.current?.macro
    if (profile && unsaved) writeMacroRecoveryCache(profile, unsaved)
    // A failed save must never replace the user's visible food with an older list.
    pendingMacroRef.current = unsaved ?? null
    const confirmedBeforeRefresh = (confirmedMacroLogs.get(profile ?? '')?.logs ?? {}) as BootstrapResponse['macro']['logs']
    const localPending = unsaved ? pendingMacro(unsaved, confirmedBeforeRefresh) : null
    if (profile && localPending) writePendingMacroCache(profile, localPending)
    setMacroSaveCritical(cause instanceof LocalFoodStorageError)
    setMacroSaveNotice(cause instanceof LocalFoodStorageError ? cause.message : cause instanceof ApiError && cause.status === 409
      ? 'The saved diary has changed. Review your local edits before retrying.'
      : cause instanceof Error && /timed out/i.test(cause.message)
        ? 'Couldn’t sync yet. Your food is saved on this device.'
        : 'Couldn’t sync your food. It’s saved on this device.')
    try {
      const fresh = await fetchBootstrap()
      const cur = bootRef.current
      if (cur && localPending) {
        const latestPending = pendingMacro(cur.macro, confirmedBeforeRefresh)
        const macro = rebaseUnsavedMacro(hydrateBootstrap(fresh).data.macro, latestPending)
        pendingMacroRef.current = macro
        const next = { ...cur, macro }
        bootRef.current = next
        setBoot(next)
        if (profile) writePendingMacroCache(profile, { ...latestPending, macro })
        cacheBootSnapshot()
      }
    } catch {
      // Keep both the visible entries and the separate pending recovery copy.
    } finally {
      macroRefreshingRef.current = false
    }
  }, [cacheBootSnapshot])

  /** Peek once on mount: reopen after 5+ minutes away → force today. */
  const staleResumeRef = useRef(consumePageLoadStaleResume())

  const applyPayload = useCallback(
    (
      raw: BootstrapResponse,
      opts?: {
        /** When false, skip hydrate write-backs (local cache is display-only). */
        allowPersist?: boolean
      },
    ) => {
      const allowPersist = opts?.allowPersist !== false
      const forceToday = staleResumeRef.current
      const todayIso = localDateISO(new Date())
      const data =
        forceToday && raw.appState.selected_date !== todayIso
          ? { ...raw, appState: { ...raw.appState, selected_date: todayIso } }
          : raw
      const hydrated = hydrateBootstrap(data)
      const incoming = pendingMacroRef.current
        ? { ...hydrated.data, macro: pendingMacroRef.current }
        : hydrated.data
      const { data: merged, keptLocal, recoveredMacroDays } = preferNewerBootstrapBundles(incoming, bootRef.current)

      bootRef.current = merged
      setBoot(merged)
      if (allowPersist) setHabitsLoaded(true)
      setLiftAssumptionPrompt(merged.liftAssumption?.pendingPrompt ?? null)

      // Never write hydrate fixes from a stale payload, and never race ahead of user saves.
      if (allowPersist) {
        const expectedMacroAt = Number(merged.macro.updatedAt) || 0
        const expectedHabitsAt = Number(merged.habits.updatedAt) || 0
        const expectedLiftAt = Number(merged.lift.updatedAt) || 0

        if ((hydrated.persist.macro || recoveredMacroDays) && !keptLocal.macro && !pendingMacroRef.current) {
          macroSaveSeq.current = macroSaveSeq.current
            .then(async () => {
              const cur = bootRef.current
              if (!cur || (Number(cur.macro.updatedAt) || 0) !== expectedMacroAt) return
              const saved = await putMacro({
                baseUpdatedAt: cur.macro.updatedAt,
                goals: cur.macro.goals,
                goalsSnapshotsByDay: cur.macro.goalsSnapshotsByDay,
                goalsHistory: cur.macro.goalsHistory,
                customFoods: cur.macro.customFoods,
                logs: confirmedMacroLogs.get(getApiProfile() ?? '')?.logs ?? cur.macro.logs,
              })
              acknowledgeMacroSave(cur.macro, saved.updatedAt)
            })
            .catch(refreshMacroAfterFailedSave)
        }
        if (hydrated.persist.habits && !keptLocal.habits) {
          habitsSaveSeq.current = habitsSaveSeq.current
            .then(async () => {
              const cur = bootRef.current
              if (!cur || (Number(cur.habits.updatedAt) || 0) !== expectedHabitsAt) return
              await putHabits({
                goals: cur.habits.goals,
                goalsSnapshotsByWeek: cur.habits.goalsSnapshotsByWeek,
                goalsHistory: cur.habits.goalsHistory,
                logs: cur.habits.logs,
                appSettings: cur.habits.appSettings,
              })
              cacheBootSnapshot()
            })
            .catch(() => undefined)
        }
        if (hydrated.persist.lift && !keptLocal.lift) {
          liftSaveSeq.current = liftSaveSeq.current
            .then(async () => {
              const cur = bootRef.current
              if (!cur || (Number(cur.lift.updatedAt) || 0) !== expectedLiftAt) return
              await putLift(cur.lift.payload)
              cacheBootSnapshot()
            })
            .catch(() => undefined)
        }
      }

      return { data: merged }
    },
    [acknowledgeMacroSave, cacheBootSnapshot, refreshMacroAfterFailedSave],
  )

  const resyncFromServer = useCallback(async () => {
    try {
      const fresh = await fetchBootstrap()
      const hydrated = applyPayload(fresh)
      const profile = getApiProfile()
      if (profile) writeBootstrapCache(profile, hydrated.data)
    } catch {
      /* ignore — user can reload if sync is critical */
    }
  }, [applyPayload])

  const voiceVersions = useRef(new Map<string,number>())
  const refreshVoiceDiary = useCallback(async (version:number,date:string) => {
    const profile=getApiProfile()
    const current=bootRef.current
    const key=profile+'/'+date
    if (!profile || !current) return false
    if ((voiceVersions.current.get(key) ?? 0)>=version) return true
    const fresh=await fetchBootstrap(false)
    const latest=bootRef.current
    if (!latest || getApiProfile()!==profile || latest.macro!==current.macro ||
      Number(fresh.macro.updatedAt)<Number(latest.macro.updatedAt) || Number(fresh.macro.updatedAt)<version) return false
    const pending=pendingMacroRef.current
    // While a save is waiting, merge newly published cards into the display only.
    // Keep any local edit or deletion of the same food and its original revision.
    if (pending) {
      const edits=new Set((pending.entryMutations ?? []).filter(op=>op.date===date).map(op=>op.id))
      const local=latest.macro.logs[date] ?? []
      const known=confirmedMacroLogs.get(profile)?.logs[date] ?? []
      const additions=(fresh.macro.logs[date] ?? []).filter(item=>!edits.has(item.id) &&
        !local.some(existing=>existing.id===item.id) && (pending.entryMutations!==undefined || !known.some(existing=>existing.id===item.id)))
      if(additions.length) {
        const macro={...latest.macro,logs:{...latest.macro.logs,[date]:[...local,...additions]}}
        const next={...latest,macro}
        pendingMacroRef.current=macro
        bootRef.current=next
        setBoot(next)
      }
      // The diary still needs the full server snapshot after the local save.
      return false
    }
    confirmedMacroLogs.set(profile,{updatedAt:fresh.macro.updatedAt,logs:structuredClone(fresh.macro.logs),
      entryRevisions:fresh.macro.entryRevisions ?? {},metadataRevision:fresh.macro.metadataRevision})
    const next={...latest,macro:hydrateBootstrap(fresh).data.macro}
    bootRef.current=next
    setBoot(next)
    voiceVersions.current.set(key,version)
    writeBootstrapCache(profile,next)
    return true
  },[])

  const load = useCallback(async () => {
    setError(null)
    const profile = getApiProfile()
    const forceToday = staleResumeRef.current
    const todayIso = localDateISO(new Date())

    if (profile) {
      const cached = readBootstrapCache(profile) ?? await readDurableBootstrap(profile).catch(()=>null)
      // Local cache is for instant UI only — never PUT it back (it can be older than the server).
      if (cached) applyPayload(cached, { allowPersist: false })
    }

    let durableRecovery = profile ? await readDurablePending(profile).catch(()=>null) : null
    const mediaDrafts=profile?await readMediaDrafts(profile).catch(()=>[]):[]
    if(mediaDrafts.length && bootRef.current){
      const macro=durableRecovery?.macro ?? bootRef.current.macro
      const logs={...macro.logs}
      const deleted=new Set((macro.entryMutations ?? []).filter(op=>op.item===null).map(op=>`${op.date}/${op.id}`))
      for(const draft of mediaDrafts){
        if(deleted.has(`${draft.date}/${draft.item.id}`) || logs[draft.date]?.some(i=>i.id===draft.item.id))continue
        logs[draft.date]=[...(logs[draft.date] ?? []),draft.item]
      }
      durableRecovery=pendingMacro({...macro,logs,entryMutations:entryChanges(macro.logs,logs,macro.entryRevisions ?? {},macro.entryMutations ?? [])},bootRef.current.macro.logs)
      if(profile) await saveDurablePending(profile,durableRecovery).catch(()=>undefined)
    }
    if (durableRecovery && bootRef.current) {
      pendingMacroRef.current = durableRecovery.macro
      const next = {...bootRef.current,macro:durableRecovery.macro}
      bootRef.current=next
      setBoot(next)
    }
    try {
      const fresh = await fetchBootstrap()
      let recovery = profile ? (await readDurablePending(profile).catch(()=>null)) ?? readPendingMacroCache(profile) : null
      if(recovery){
        for(const draft of mediaDrafts){
          if(!fresh.macro.entryRevisions?.[draft.date]?.[draft.item.id])continue
          const serverItem=fresh.macro.logs[draft.date]?.find(i=>i.id===draft.item.id)
          // Remove only the orphan placeholder synthesized above; retained user edits
          // and explicitly queued mutations still control their own entry.
          const hasEdit=(recovery.macro.entryMutations ?? []).some(op=>op.id===draft.item.id && op.date===draft.date && op.baseRevision>0)
          if(!hasEdit){
            recovery.macro.logs[draft.date]=(recovery.macro.logs[draft.date] ?? []).filter(i=>i.id!==draft.item.id)
            if(serverItem)recovery.macro.logs[draft.date].push(serverItem)
            recovery.macro.entryMutations=(recovery.macro.entryMutations ?? []).filter(op=>op.id!==draft.item.id || op.date!==draft.date)
          }
        }
      }
      if(recovery && !recoveryHasChanges(fresh.macro,rebaseUnsavedMacro(fresh.macro,recovery))){
        if(profile){
          await acknowledgeDurablePending(profile,recovery.macro.clientSaveId).catch(()=>undefined)
          writePendingMacroCache(profile,null)
        }
        recovery=null
        pendingMacroRef.current=null
        setMacroRecoveryAvailable(false)
        setMacroSaveNotice(null)
      }
      const legacyRecovery = !recovery && profile ? readLegacyFoodRecovery(profile, fresh.macro, todayIso) : null
      if (legacyRecovery && profile) {
        // Older copies may include an intentional deletion. Let the user review first.
        writePendingMacroCache(profile, { ...legacyRecovery, requiresReview:true })
        autoSyncAllowedRef.current=false
        setMacroRecoveryAvailable(true)
        setMacroSaveNotice('This device has additional food entries available to review.')
      }
      if (recovery && canResumeRecovery(fresh.macro,recovery)) {
        autoSyncAllowedRef.current=true
        setMacroRecoveryAvailable(false)
        pendingMacroRef.current = rebaseUnsavedMacro(fresh.macro, recovery)
        setMacroSaveNotice(null)
      } else if (recovery) {
        autoSyncAllowedRef.current=false
        setMacroRecoveryAvailable(true)
        setMacroSaveNotice('This device has diary edits to review.')
      }
      const hydrated = applyPayload(fresh)
      setOutboxReady(true)
      if (profile) {writeBootstrapCache(profile, hydrated.data);void writeDurableBootstrap(profile,hydrated.data).catch(()=>undefined)}
      if (forceToday) {
        staleResumeRef.current = false
        markPageLoadStaleResumeHandled()
        void patchAppState({ selected_date: todayIso }).catch(() => undefined)
      }
    } catch (e) {
      if (bootRef.current) {
        if (forceToday) {
          staleResumeRef.current = false
          markPageLoadStaleResumeHandled()
          void patchAppState({ selected_date: todayIso }).catch(() => undefined)
        }
        return
      }
      const base = e instanceof Error ? e.message : 'Failed to load'
      const apiDown =
        base === 'Internal Server Error' ||
        base === 'Failed to fetch' ||
        base.includes('NetworkError') ||
        base.includes('ECONNREFUSED') ||
        base.includes('no such table') ||
        base.includes('auth token') ||
        base.includes('remote proxy')
      const notFound = base === 'Not Found' || base.includes('404')
      const hint = notFound
        ? ' Deploy the Worker (`npm run deploy`) or restart dev with `npm run dev` (local API on :8787).'
        : apiDown
          ? ' Check your internet connection and run `npm run dev` (Vite on 9024 + local Worker, live D1).'
          : ''
      setError(base + hint)
    }
  }, [applyPayload])

  useEffect(() => {
    void load()
  }, [load])

  const appState = boot?.appState
  const selectedTab = (appState?.selected_tab as BottomTab) || 'habits'
  const settingsOpen = Boolean(appState?.settings_open)
  const settingsSection = (appState?.settings_section as SettingsSection) || 'habits'
  const liftSubRoute = (appState?.lift_sub_route as LiftSubRoute) || 'workout'
  const rawLiftDayIndex = Number(appState?.lift_current_day_index ?? 0)

  const selectedDateStr = appState?.selected_date || localDateISO(new Date())
  const currentDate = useMemo(() => parseISODateOnly(selectedDateStr), [selectedDateStr])
  const todayDateStr = localDateISO(new Date())

  const habitsGoals = boot?.habits.goals as HabitsGoals
  const habitsLogs = boot?.habits.logs || {}
  const habitsSettings = boot?.habits.appSettings || { firstDayOfWeek: 0 }

  const habitsGoalsBundle = useMemo<HabitsGoalsBundleData>(
    () => ({
      current: habitsGoals,
      snapshotsByWeek: boot?.habits.goalsSnapshotsByWeek ?? {},
      goalHistory: boot?.habits.goalsHistory ?? [],
    }),
    [habitsGoals, boot?.habits.goalsSnapshotsByWeek, boot?.habits.goalsHistory],
  )

  const macroGoals = useMemo(
    () => normalizeMacroGoals(boot?.macro.goals),
    [boot?.macro.goals],
  )

  const macroGoalsBundle = useMemo<MacroGoalsBundleData>(
    () => ({
      current: macroGoals,
      snapshotsByDay: boot?.macro.goalsSnapshotsByDay ?? {},
      goalHistory: boot?.macro.goalsHistory ?? [],
    }),
    [macroGoals, boot?.macro.goalsSnapshotsByDay, boot?.macro.goalsHistory],
  )

  const macroGoalsForDate = useMemo(() => {
    const targets = resolveMacroDayTargets(selectedDateStr, macroGoalsBundle, todayDateStr)
    return { ...macroGoals, ...targets }
  }, [macroGoals, macroGoalsBundle, selectedDateStr, todayDateStr])

  const macroLogs = boot?.macro.logs || {}
  const macroFoods = boot?.macro.customFoods || []

  const liftPayload: LiftPayload = (boot?.lift.payload || {
    days: [],
    workouts: [],
    statuses: [],
    history: [],
    availablePlates: [],
    weightUnit: 'lbs',
    plateUnit: 'lbs',
  }) as LiftPayload

  const sortedLiftDays = useMemo(
    () => [...liftPayload.days].sort((a, b) => (a.order || 0) - (b.order || 0)),
    [liftPayload.days],
  )

  const safeLiftDayIndex = useMemo(() => {
    const len = sortedLiftDays.length
    if (len === 0) return 0
    const n = Number.isFinite(rawLiftDayIndex) ? Math.floor(rawLiftDayIndex) : 0
    return Math.max(0, Math.min(len - 1, n))
  }, [sortedLiftDays.length, rawLiftDayIndex])

  const currentLiftDayId = sortedLiftDays[safeLiftDayIndex]?.id

  const liftDayWorkouts = useMemo(() => {
    if (!currentLiftDayId) return []
    const plates = liftPayload.availablePlates || []
    return liftPayload.workouts
      .filter((w) => w.dayId === currentLiftDayId)
      .map((w) => workoutWithSessionWeight(w, liftPayload.history, plates))
  }, [currentLiftDayId, liftPayload.availablePlates, liftPayload.history, liftPayload.workouts])

  const mergeAppState = useCallback((row: AppStateRow) => {
    setBoot((prev) => (prev ? { ...prev, appState: row as AppStateRow } : prev))
  }, [])

  const persistAppState = useCallback(
    (patch: Parameters<typeof patchAppState>[0]) => {
      let rollback: AppStateRow | null = null
      setBoot((prev) => {
        if (!prev?.appState) return prev
        rollback = prev.appState
        return { ...prev, appState: applyAppStatePatch(prev.appState, patch) }
      })
      void patchAppState(patch)
        .then((res) => mergeAppState(res.appState))
        .catch(() => {
          if (rollback) mergeAppState(rollback)
        })
    },
    [mergeAppState],
  )

  useEffect(() => {
    const onHidden = () => recordAppHiddenAt()
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      const stale = wasHiddenLongEnough()
      clearAppHiddenAt()
      if (!stale) return
      persistAppState({ selected_date: localDateISO(new Date()) })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        onHidden()
        return
      }
      onVisible()
      // Siri shortcuts write habits server-side while the app is backgrounded.
      void resyncFromServer()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onHidden)
    window.addEventListener('pageshow', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onHidden)
      window.removeEventListener('pageshow', onVisible)
    }
  }, [persistAppState, resyncFromServer])

  const changeDate = useCallback(
    (delta: number) => {
      const next = new Date(currentDate)
      next.setDate(next.getDate() + delta)
      persistAppState({ selected_date: localDateISO(next) })
    },
    [currentDate, persistAppState],
  )

  const isTodaySelected = selectedDateStr === todayDateStr

  const habitsWeekPercentRange = useMemo(() => {
    if (!boot || !isTodaySelected || !habitsGoals) return null
    const weekDates = getWeekDatesFor(currentDate, habitsSettings.firstDayOfWeek)
    const weekGoals = resolveHabitsWeekGoals(
      weekDates[0]!,
      habitsGoalsBundle,
      habitsSettings.firstDayOfWeek,
      todayDateStr,
    )
    return computeWeekPercentageRange(weekDates, habitsLogs, weekGoals, todayDateStr)
  }, [
    boot,
    currentDate,
    habitsGoals,
    habitsGoalsBundle,
    habitsLogs,
    habitsSettings.firstDayOfWeek,
    isTodaySelected,
    todayDateStr,
  ])

  const goToToday = useCallback(() => {
    persistAppState({ selected_date: todayDateStr })
  }, [persistAppState, todayDateStr])

  const setTab = useCallback(
    (tab: BottomTab) => {
      persistAppState({ selected_tab: tab })
    },
    [persistAppState],
  )

  const openSettings = useCallback(() => {
    persistAppState({ settings_open: true, settings_section: selectedTab as unknown as SettingsSection })
  }, [persistAppState, selectedTab])

  const closeSettings = useCallback(() => {
    persistAppState({ settings_open: false })
  }, [persistAppState])

  /** Bottom nav: in settings, same icon closes settings; another icon switches settings section; otherwise switches tracker tab. */
  const selectBottomTab = useCallback(
    (tab: BottomTab) => {
      if (settingsOpen) {
        if (tab === settingsSection) {
          closeSettings()
        } else {
          persistAppState({
            selected_tab: tab,
            settings_section: tab as SettingsSection,
            settings_open: true,
          })
        }
      } else if (tab === 'lift') {
        persistAppState({ selected_tab: tab, lift_sub_route: 'workout' })
      } else {
        setTab(tab)
      }
    },
    [closeSettings, persistAppState, setTab, settingsOpen, settingsSection],
  )

  const navActiveTab: BottomTab = settingsOpen ? (settingsSection as BottomTab) : selectedTab

  const swipeTrackerTab = useCallback(
    (tab: BottomTab) => {
      if (tab === 'lift') {
        persistAppState({ selected_tab: tab, lift_sub_route: 'workout' })
      } else {
        setTab(tab)
      }
    },
    [persistAppState, setTab],
  )

  const swipeSettingsTab = useCallback(
    (tab: BottomTab) => {
      persistAppState({
        selected_tab: tab,
        settings_section: tab as SettingsSection,
        settings_open: true,
      })
    },
    [persistAppState],
  )

  const setLiftDayIndex = useCallback(
    (idx: number) => {
      persistAppState({ lift_current_day_index: idx })
    },
    [persistAppState],
  )

  useEffect(() => {
    if (!boot) {
      setUiReady(false)
      return
    }
    let cancelled = false
    const activeTab = resolveActiveTab(boot.appState)
    void TAB_SCREEN_LOADERS[activeTab]()
      .then(() => {
        if (!cancelled) setUiReady(true)
      })
      .catch(() => {
        if (!cancelled) setUiReady(true)
      })
    prefetchInactiveTabChunks(activeTab)
    return () => {
      cancelled = true
    }
  }, [boot])

  useEffect(() => {
    if (sortedLiftDays.length === 0) return
    if (safeLiftDayIndex !== rawLiftDayIndex) {
      void setLiftDayIndex(safeLiftDayIndex)
    }
  }, [rawLiftDayIndex, safeLiftDayIndex, setLiftDayIndex, sortedLiftDays.length])

  const saveHabitsBundle = useCallback(
    (next: {
      goals?: HabitsGoals
      updateLogs?: (logs: Record<string, DayLog>) => Record<string, DayLog>
      appSettings?: { firstDayOfWeek: number }
      confirmBeforeApplying?: boolean
    }) => {
      const save = habitsSaveSeq.current
        .then(async () => {
          const prev = bootRef.current
          if (!prev) return false

          const appSettings = next.appSettings ?? prev.habits.appSettings ?? { firstDayOfWeek: 0 }
          const previousLogs = prev.habits.logs ?? {}
          const logs = next.updateLogs?.(previousLogs) ?? previousLogs
          if (next.updateLogs && logs === previousLogs) return true
          let bundle: HabitsGoalsBundleData = {
            current: prev.habits.goals as HabitsGoals,
            snapshotsByWeek: prev.habits.goalsSnapshotsByWeek ?? {},
            goalHistory: prev.habits.goalsHistory ?? [],
          }
          if (next.goals) {
            bundle = recordHabitsGoalChange(bundle, next.goals, appSettings.firstDayOfWeek, todayDateStr)
            const cemented = cementHabitsSnapshots(
              bundle,
              Object.keys(logs),
              currentDate,
              appSettings.firstDayOfWeek,
              todayDateStr,
            )
            if (cemented.changed) bundle = cemented.bundle
          }

          const habits = {
            goals: bundle.current,
            goalsSnapshotsByWeek: bundle.snapshotsByWeek,
            goalsHistory: bundle.goalHistory,
            logs,
            appSettings,
            updatedAt: Date.now(),
          }
          if (!next.confirmBeforeApplying) {
            const nextBoot = { ...prev, habits }
            bootRef.current = nextBoot
            setBoot(nextBoot)
          }

          const saved = await putHabits({
            goals: habits.goals,
            goalsSnapshotsByWeek: habits.goalsSnapshotsByWeek,
            goalsHistory: habits.goalsHistory,
            logs: habits.logs,
            appSettings: habits.appSettings,
          })
          if (next.confirmBeforeApplying && bootRef.current) {
            const latest = bootRef.current
            const nextBoot = { ...latest, habits: { ...habits, updatedAt: saved.updatedAt ?? habits.updatedAt } }
            bootRef.current = nextBoot
            setBoot(nextBoot)
          }
          cacheBootSnapshot()
          return true
        })
        .catch(async () => {
          if (!next.confirmBeforeApplying) await resyncFromServer()
          return false
        })
      habitsSaveSeq.current = save.then(() => undefined)
      return save
    },
    [cacheBootSnapshot, currentDate, resyncFromServer, todayDateStr],
  )

  useEffect(() => {
    if (!boot || !habitsLoaded || liftAssumptionPrompt) {
      setDietPrompt(null)
      return
    }
    const next = findDietTargetBandPrompt(
      habitsLogs,
      macroLogs,
      (date) => {
        const weekStart = getWeekStartISO(date, habitsSettings.firstDayOfWeek)
        return resolveHabitsWeekGoals(
          weekStart,
          habitsGoalsBundle,
          habitsSettings.firstDayOfWeek,
          todayDateStr,
        ).diet
      },
      (date) => resolveMacroDayTargets(date, macroGoalsBundle, todayDateStr),
      todayDateStr,
    )
    setDietPrompt(next)
  }, [
    boot,
    habitsLoaded,
    habitsGoalsBundle,
    habitsLogs,
    habitsSettings.firstDayOfWeek,
    liftAssumptionPrompt,
    macroGoalsBundle,
    macroLogs,
    todayDateStr,
  ])

  const saveMacroBundle = useCallback(
    (next: {
      goals?: typeof macroGoals
      logs?: Record<string, MacroDayItem[]>
      customFoods?: MacroCustomFood[]
    }) => {
      const generation = macroSaveGeneration.current
      const editVersion = ++macroEditVersion.current
      const prev = bootRef.current
      if (!prev) return macroSaveSeq.current
      let bundle: MacroGoalsBundleData = {
        current: normalizeMacroGoals(prev.macro.goals),
        snapshotsByDay: prev.macro.goalsSnapshotsByDay ?? {},
        goalHistory: prev.macro.goalsHistory ?? [],
      }
      if (next.goals) {
        bundle = recordMacroGoalChange(bundle, next.goals, todayDateStr)
        const cemented = cementMacroSnapshots(bundle, Object.keys(prev.macro.logs || {}), todayDateStr)
        if (cemented.changed) bundle = cemented.bundle
      }
      const mergedLogs = next.logs ? mergeMacroLogs(prev.macro.logs, next.logs) : prev.macro.logs
      const library = reconcileFoodLibrary(next.customFoods ?? prev.macro.customFoods, mergedLogs)
      const macro:BootstrapResponse['macro'] = {
        goals: bundle.current,
        goalsSnapshotsByDay: bundle.snapshotsByDay,
        goalsHistory: bundle.goalHistory,
        customFoods: library,
        logs: mergedLogs,
        updatedAt: prev.macro.updatedAt,
        entryRevisions: confirmedMacroLogs.get(getApiProfile() ?? '')?.entryRevisions ?? prev.macro.entryRevisions ?? {},
        entryMutations: entryChanges(prev.macro.logs,mergedLogs,
          confirmedMacroLogs.get(getApiProfile() ?? '')?.entryRevisions ?? prev.macro.entryRevisions ?? {},
          pendingMacroRef.current?.entryMutations ?? []),
        clientSaveId: crypto.randomUUID(),
      }
      macroSaveSeq.current = queueMacroSave(macroSaveSeq.current, macro, {
        stage: value => { const current=bootRef.current; if(current) bootRef.current={...current,macro:value} },
        durable: async value => {
          const profile=getApiProfile()
          if(profile) await saveDurablePending(profile,pendingMacro(value,(confirmedMacroLogs.get(profile)?.logs ?? {})))
        },
        read: () => bootRef.current?.macro,
        publish: (value) => {
          const profile=getApiProfile()
          if (!pendingMacroRef.current) {
            value={...value,entryMutations:[],entryRevisions:confirmedMacroLogs.get(profile ?? '')?.entryRevisions ?? value.entryRevisions}
            if(profile) void acknowledgeDurablePending(profile,value.clientSaveId).catch(()=>undefined)
          }
          const current = bootRef.current
          if (!current) return
          const nextBoot = { ...current, macro: value }
          bootRef.current = nextBoot
          setBoot(nextBoot)
          if (profile) writeMacroRecoveryCache(profile, value)
          cacheBootSnapshot()
        },
        pending: (value) => {
          pendingMacroRef.current = value
          const profile = getApiProfile()
          if (profile) writePendingMacroCache(profile, value
            ? pendingMacro(value, (confirmedMacroLogs.get(profile)?.logs ?? {}) as BootstrapResponse['macro']['logs']) : null)
        },
        persist: (snapshot, revision) => putMacro({ ...snapshot, baseUpdatedAt: revision }),
        isCurrent: () => generation === macroSaveGeneration.current,
        isLatest: () => editVersion === macroEditVersion.current,
        saved: () => {setMacroSaveNotice(null);setMacroSaveCritical(false)},
      }).catch(refreshMacroAfterFailedSave)
      return macroSaveSeq.current
    },
    [cacheBootSnapshot, refreshMacroAfterFailedSave, todayDateStr],
  )

  const flushPendingMacro=useCallback(async (manual=false)=>{
    if(flushingMacroRef.current || (!manual && !autoSyncAllowedRef.current)) return
    const pending=pendingMacroRef.current
    if(!pending) return
    flushingMacroRef.current=true
    setMacroSaveBusy(true)
    if(manual) autoSyncAllowedRef.current=true
    const before=confirmedMacroLogs.get(getApiProfile() ?? '')?.logs ?? {}
    try {
      const fresh=await fetchBootstrap()
      const current=bootRef.current
      if(!current) return
      const recovery=pendingMacro(current.macro,before)
      if (!manual && !canResumeRecovery(fresh.macro,recovery)) {
        autoSyncAllowedRef.current=false
        setMacroRecoveryAvailable(true)
        setMacroSaveNotice('This device has diary edits to review.')
        return
      }
      const rebased=rebaseUnsavedMacro(fresh.macro,recovery)
      pendingMacroRef.current=rebased
      bootRef.current={...current,macro:rebased}
      setBoot(bootRef.current)
      await saveMacroBundle({goals:rebased.goals,logs:rebased.logs,customFoods:rebased.customFoods})
    } catch(error) {await refreshMacroAfterFailedSave(error)}
    finally {flushingMacroRef.current=false;setMacroSaveBusy(false)}
  },[refreshMacroAfterFailedSave,saveMacroBundle])
  useEffect(()=>{
    if(outboxReady && navigator.onLine) void flushPendingMacro()
    const online=()=>{void flushPendingMacro()}
    window.addEventListener('online',online)
    return ()=>window.removeEventListener('online',online)
  },[outboxReady,flushPendingMacro])

  const saveLiftBundle = useCallback((next: LiftPayload) => {
    setBoot((prev) => {
      if (!prev) return prev
      const nextBoot = { ...prev, lift: { payload: next, updatedAt: Date.now() } }
      bootRef.current = nextBoot
      return nextBoot
    })

    liftSaveSeq.current = liftSaveSeq.current
      .then(async () => {
        await putLift(next)
        cacheBootSnapshot()
      })
      .catch(() => resyncFromServer())
    return liftSaveSeq.current
  }, [cacheBootSnapshot, resyncFromServer])

  const liftTimerEnabled =
    selectedTab === 'lift' && !settingsOpen && liftSubRoute === 'workout'

  const liftTimer = useLiftTimer({
    payload: liftPayload,
    dayId: currentLiftDayId,
    dayWorkouts: liftDayWorkouts,
    enabled: liftTimerEnabled,
    onPersist: (next) => void saveLiftBundle(next),
  })

  useEffect(() => {
    if (settingsOpen && liftTimer.isPlaying) {
      liftTimer.pause()
    }
  }, [settingsOpen, liftTimer.isPlaying, liftTimer.pause])

  const markLiftHabitIfNeeded = useCallback(
    (localDate: string) => {
      void saveHabitsBundle({
        updateLogs: (logs) => {
          const dayLog = logs[localDate] ?? {}
          return dayLog.lift ? logs : { ...logs, [localDate]: { ...dayLog, lift: true } }
        },
      })
    },
    [saveHabitsBundle],
  )

  const handleLiftWorkoutSubmitted = useCallback(
    (dayId: string, localDate: string, performedWorkout = true) => {
      if (performedWorkout) markLiftHabitIfNeeded(localDate)
      void clearLiftAssumption({ dayId, localDate }).catch(() => {})
      setLiftAssumptionPrompt((prev) =>
        prev && prev.dayId === dayId && prev.localDate === localDate ? null : prev,
      )
    },
    [markLiftHabitIfNeeded],
  )

  const dismissLiftAssumptionPrompt = useCallback(async () => {
    const prompt = liftAssumptionPrompt
    if (!prompt || liftAssumptionBusy) return
    setLiftAssumptionBusy(true)
    try {
      await dismissLiftAssumption({ dayId: prompt.dayId, localDate: prompt.localDate })
      setLiftAssumptionPrompt(null)
    } finally {
      setLiftAssumptionBusy(false)
    }
  }, [liftAssumptionBusy, liftAssumptionPrompt])

  const submitLiftAssumptionPrompt = useCallback(async () => {
    const prompt = liftAssumptionPrompt
    const prev = bootRef.current
    if (!prompt || !prev || liftAssumptionBusy) return
    setLiftAssumptionBusy(true)
    try {
      const { buildSubmitWorkoutDayPayload } = await import('./features/lift/submitWorkoutDay')
      const payload = prev.lift.payload as LiftPayload
      const { nextPayload } = buildSubmitWorkoutDayPayload(payload, prompt.dayId, {
        localDate: prompt.localDate,
        advanceDayIndex: false,
      })
      await saveLiftBundle(nextPayload)
      handleLiftWorkoutSubmitted(prompt.dayId, prompt.localDate)
    } finally {
      setLiftAssumptionBusy(false)
    }
  }, [handleLiftWorkoutSubmitted, liftAssumptionBusy, liftAssumptionPrompt, saveLiftBundle])

  const answerDietTargetBandPrompt = useCallback(async (countAsDietDay: boolean) => {
    const prompt = dietPrompt
    if (!prompt || dietPromptBusy) return
    setDietPromptBusy(true)
    setDietPromptError(null)
    try {
      const saved = await saveHabitsBundle({
        confirmBeforeApplying: true,
        updateLogs: (logs) => {
          const day = logs[prompt.localDate] ?? {}
          if (day.dietPromptResolved || day.diet) return logs
          return {
            ...logs,
            [prompt.localDate]: countAsDietDay
              ? { ...day, diet: true, dietPromptResolved: true }
              : { ...day, dietPromptResolved: true },
          }
        },
      })
      if (saved) setDietPrompt(null)
      else setDietPromptError('Couldn’t save your answer. Please try again.')
    } finally {
      setDietPromptBusy(false)
    }
  }, [dietPrompt, dietPromptBusy, saveHabitsBundle])

  const [sidebarOpen, setSidebarOpen] = useState(false)

  const headerTitle = settingsOpen
    ? settingsSection === 'habits'
      ? 'Goals · Settings'
      : settingsSection === 'macro'
        ? 'Diet · Settings'
        : 'Lift · Settings'
    : selectedTab === 'lift'
      ? liftSubRoute === 'workout'
        ? ''
        : liftSubRoute === 'plan'
          ? 'Plan'
          : 'Log'
      : currentDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

  useEffect(() => {
    if (selectedTab !== 'lift' || liftSubRoute !== 'log') return
    scrollAppMainToTop()
  }, [selectedTab, liftSubRoute])

  useEffect(() => {
    scrollAppMainToTop()
  }, [settingsOpen])

  const contentMounted = Boolean(boot && appState && uiReady)

  useLayoutEffect(() => {
    if (!contentMounted) {
      setLoadingVisible(true)
      return
    }
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!cancelled) setLoadingVisible(false)
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [contentMounted])

  const showLoading = !boot || !appState || !uiReady || loadingVisible

  if (error) {
    return (
      <div className="min-h-screen bg-black text-white flex flex-col items-center justify-center p-8 gap-4">
        <p className="text-sm text-red-400 text-center max-w-md">{error}</p>
        <button type="button" onClick={() => void load()} className="px-4 py-2 rounded-xl bg-emerald-400 text-black font-black">
          Retry
        </button>
      </div>
    )
  }

  return (
    <>
      {contentMounted ? (
      <Suspense fallback={null}>
      <div
        id="app-root"
        className="flex h-dvh max-h-dvh flex-col overflow-hidden bg-black font-sans antialiased text-white selection:bg-emerald-400/30 relative"
      >
      <header className="fixed top-0 left-0 right-0 z-40 w-full bg-black pt-[calc(env(safe-area-inset-top,0px)+var(--app-header-pad-top))] pb-[var(--app-header-pad-bottom)]">
        <div className="mx-auto grid min-h-[var(--app-header-row-height)] w-full max-w-[var(--app-max-width)] grid-cols-[1fr_auto_1fr] items-center gap-2 px-[var(--app-pad-x)]">
          <div className="flex min-w-0 items-center gap-1 justify-self-start justify-start">
            <button
              type="button"
              aria-label={settingsOpen ? 'Close settings' : 'Open settings'}
              aria-pressed={settingsOpen}
              onClick={() => void (settingsOpen ? closeSettings() : openSettings())}
              className={`p-3 rounded-2xl transition-all duration-300 active:scale-95 ${
                settingsOpen
                  ? 'text-emerald-400 bg-black/50'
                  : 'text-neutral-500 hover:text-white hover:bg-neutral-800/50'
              }`}
            >
              <Settings2 className="h-6 w-6" />
            </button>
            {selectedTab === 'lift' && !settingsOpen && liftSubRoute === 'log' ? (
              <button
                type="button"
                aria-label="Back to workout"
                onClick={() => void persistAppState({ lift_sub_route: 'workout' })}
                className="p-2 text-white hover:text-emerald-400 rounded-full hover:bg-neutral-900"
              >
                <ChevronLeft className="w-6 h-6" />
              </button>
            ) : SHOW_HAMBURGER_MENU ? (
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                className="p-2 text-white hover:text-emerald-400 rounded-full hover:bg-neutral-900"
              >
                <Menu className="w-6 h-6" />
              </button>
            ) : null}
          </div>

          <div className="flex min-w-0 max-w-[min(100%,calc(100vw-10rem))] flex-col items-center justify-center gap-1 text-center">
            {settingsOpen ? (
              <h1 className="text-sm font-black text-white tracking-widest uppercase">{headerTitle}</h1>
            ) : selectedTab === 'habits' || selectedTab === 'macro' ? (
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => void changeDate(-1)}
                  className="p-2 text-neutral-500 hover:text-white rounded-full hover:bg-neutral-900"
                >
                  ‹
                </button>
                <h1 className="text-sm font-black text-white tracking-widest uppercase">{headerTitle}</h1>
                <button
                  type="button"
                  onClick={() => void changeDate(1)}
                  className="p-2 text-neutral-500 hover:text-white rounded-full hover:bg-neutral-900"
                >
                  ›
                </button>
              </div>
            ) : selectedTab === 'lift' && liftSubRoute === 'workout' && sortedLiftDays.length > 0 ? (
              <details className="group relative w-max max-w-[min(200px,calc(100vw-8rem))] shrink-0 rounded-full border border-emerald-500/40 bg-neutral-900/60">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1.5 pl-3 pr-2 text-left [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 truncate font-black text-xs uppercase tracking-widest text-white">
                    {sortedLiftDays[safeLiftDayIndex]?.name ?? ''}
                  </span>
                  <ChevronDown className="h-4 w-4 shrink-0 text-emerald-400 transition-transform group-open:rotate-180" />
                </summary>
                <div className="absolute left-1/2 top-[calc(100%+6px)] z-50 min-w-[10rem] max-w-[min(calc(100vw-2rem),220px)] -translate-x-1/2 overflow-hidden rounded-xl border border-emerald-500/40 bg-neutral-900 py-1 shadow-xl">
                  {sortedLiftDays.map((d, idx) => (
                    <button
                      key={d.id}
                      type="button"
                      className={`block w-full truncate px-4 py-2.5 text-left font-black text-xs uppercase tracking-widest transition-colors ${
                        idx === safeLiftDayIndex
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'text-white hover:bg-neutral-800'
                      }`}
                      onClick={(ev) => {
                        void setLiftDayIndex(idx)
                        ev.currentTarget.closest('details')?.removeAttribute('open')
                      }}
                    >
                      {d.name}
                    </button>
                  ))}
                  <div className="my-1 border-t border-neutral-700" role="separator" />
                  <button
                    type="button"
                    className="block w-full px-4 py-3 text-left text-sm font-semibold tracking-tight text-neutral-400 transition-colors hover:bg-neutral-800/80 hover:text-emerald-400"
                    onClick={(ev) => {
                      void persistAppState({ lift_sub_route: 'plan' })
                      ev.currentTarget.closest('details')?.removeAttribute('open')
                    }}
                  >
                    Edit Workouts
                  </button>
                </div>
              </details>
            ) : headerTitle ? (
              <h1 className="text-sm font-black text-white tracking-widest uppercase">{headerTitle}</h1>
            ) : (
              <span className="sr-only">Lift</span>
            )}
          </div>

          <div className="flex min-w-0 items-center justify-self-end justify-end">
            {settingsOpen && authEnabled ? (
              <button
                type="button"
                aria-label="Log out"
                onClick={() => signOut()}
                className="p-3 rounded-2xl text-[var(--color-danger)] transition-all duration-300 active:scale-95 hover:bg-red-950/40"
              >
                <LogOut className="h-6 w-6" />
              </button>
            ) : !settingsOpen && selectedTab === 'lift' && liftSubRoute === 'workout' ? (
              <LiftTimerHeaderControl timer={liftTimer} />
            ) : !settingsOpen && selectedTab === 'habits' && isTodaySelected && habitsWeekPercentRange ? (
              <span className="shrink-0 font-black text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                {habitsWeekPercentRange.min === habitsWeekPercentRange.max
                  ? `${habitsWeekPercentRange.min}%`
                  : `${habitsWeekPercentRange.min}-${habitsWeekPercentRange.max}%`}
              </span>
            ) : !settingsOpen &&
              (selectedTab === 'habits' || selectedTab === 'macro') &&
              !isTodaySelected ? (
              <AppAccentTextButton onClick={() => void goToToday()}>Today</AppAccentTextButton>
            ) : (
              <div className="h-10 w-12 shrink-0" aria-hidden />
            )}
          </div>
        </div>
      </header>

      <main
        id="app-main"
        className="mx-auto flex min-h-0 w-full max-w-[var(--app-max-width)] flex-1 flex-col overflow-hidden pt-[var(--app-main-pad-top)]"
      >
        {macroSaveNotice && (macroSaveCritical || (settingsOpen && settingsSection === 'macro')) && (
          <div role="alert" className={`mx-4 mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg px-3 py-2 text-xs ${macroSaveCritical ? 'bg-red-500/10 text-red-200' : 'bg-white/5 text-white/60'}`}>
            <p className="min-w-0 flex-1">{macroSaveNotice}</p>
            {macroRecoveryAvailable ? (
              <button type="button" className="shrink-0 py-1 font-medium text-white/80 hover:text-white" onClick={async () => {
                const profile = getApiProfile()
                const recovery = profile ? (await readDurablePending(profile).catch(()=>null)) ?? readPendingMacroCache(profile) : null
                const cur = bootRef.current
                if (!recovery || !cur) return
                const macro = rebaseUnsavedMacro(cur.macro, recovery)
                pendingMacroRef.current = macro
                bootRef.current = { ...cur, macro }
                setBoot(bootRef.current)
                setMacroRecoveryAvailable(false)
                setMacroSaveNotice('Recovered edits are ready to save.')
              }}>Review edits</button>
            ) : (
              <button type="button" disabled={macroSaveBusy} className="shrink-0 py-1 font-medium text-white/80 hover:text-white disabled:opacity-60"
                onClick={()=>void flushPendingMacro(true)}>{macroSaveBusy ? 'Saving…' : 'Retry'}</button>
            )}
          </div>
        )}
        {settingsOpen ? (
          <TabPager
            activeTab={settingsSection as BottomTab}
            onTabChange={swipeSettingsTab}
            className="animate-in fade-in duration-300"
            pages={{
              habits: (
                <HabitsScreen
                  currentDate={currentDate}
                  goals={habitsGoals}
                  goalsBundle={habitsGoalsBundle}
                  logs={habitsLogs}
                  appSettings={habitsSettings}
                  view="settings"
                  onSaveGoals={(g) => void saveHabitsBundle({ goals: g })}
                  onSaveLogs={(updateLogs) => void saveHabitsBundle({ updateLogs })}
                  onSaveAppSettings={(s) => void saveHabitsBundle({ appSettings: s })}
                />
              ),
              macro: (
                <MacroScreen
                  currentDate={currentDate}
                  goals={macroGoals}
                  logs={macroLogs}
                  customFoods={macroFoods}
                  view="settings"
                  onSaveGoals={(g) => void saveMacroBundle({ goals: g })}
                />
              ),
              lift: (
                <LiftScreen
                  payload={liftPayload}
                  subRoute={liftSubRoute}
                  currentDayIndex={safeLiftDayIndex}
                  onDayIndexChange={(i) => void setLiftDayIndex(i)}
                  view="settings"
                  onPersist={(next) => void saveLiftBundle(next)}
                  onWorkoutSubmitted={handleLiftWorkoutSubmitted}
                />
              ),
            }}
          />
        ) : (
          <TabPager
            activeTab={selectedTab}
            onTabChange={swipeTrackerTab}
            pages={{
              habits: (
                <HabitsScreen
                  currentDate={currentDate}
                  goals={habitsGoals}
                  goalsBundle={habitsGoalsBundle}
                  logs={habitsLogs}
                  appSettings={habitsSettings}
                  view="tracker"
                  onSaveGoals={(g) => void saveHabitsBundle({ goals: g })}
                  onSaveLogs={(updateLogs) => void saveHabitsBundle({ updateLogs })}
                  onSaveAppSettings={(s) => void saveHabitsBundle({ appSettings: s })}
                />
              ),
              macro: (
                <MacroScreen
                  currentDate={currentDate}
                  goals={macroGoalsForDate}
                  logs={macroLogs}
                  customFoods={macroFoods}
                  view="tracker"
                  onVoiceVersion={refreshVoiceDiary}
                  onSaveGoals={(g) => void saveMacroBundle({ goals: g })}
                  onSaveLogs={(l) => void saveMacroBundle({ logs: l })}
                  onSaveFoods={(foods) => void saveMacroBundle({ customFoods: foods })}
                />
              ),
              lift: (
                <LiftScreen
                  payload={liftPayload}
                  subRoute={liftSubRoute}
                  currentDayIndex={safeLiftDayIndex}
                  onDayIndexChange={(i) => void setLiftDayIndex(i)}
                  view="tracker"
                  trackOpenSession={selectedTab === 'lift' && !settingsOpen && liftSubRoute === 'workout'}
                  onPersist={(next) => void saveLiftBundle(next)}
                  onSeeAllLog={() => void persistAppState({ lift_sub_route: 'log' })}
                  onWorkoutSubmitted={handleLiftWorkoutSubmitted}
                  liftTimer={{
                    session: liftTimer.session,
                    liveElapsedMs: liftTimer.liveElapsedMs,
                    activeWorkoutId: liftTimer.activeWorkoutId,
                    displayStatus: liftTimer.displayStatus,
                    seekToWorkout: liftTimer.seekToWorkout,
                  }}
                />
              ),
            }}
          />
        )}
      </main>

      <nav
        className="fixed bottom-0 left-0 right-0 z-30 w-full border-t border-neutral-800/80 bg-neutral-900/95 backdrop-blur-md rounded-t-2xl"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)', boxShadow: 'var(--shadow-nav)' }}
      >
        <div className="mx-auto flex h-[var(--app-nav-bar-height)] w-full max-w-[var(--app-max-width)] items-center justify-center gap-12 px-6">
          <button
            type="button"
            aria-label="Habits"
            aria-current={navActiveTab === 'habits' ? 'page' : undefined}
            onClick={() => void selectBottomTab('habits')}
            className={bottomNavButtonClass(navActiveTab === 'habits')}
          >
            <Target size={22} strokeWidth={navActiveTab === 'habits' ? 2.5 : 2} />
          </button>
          <button
            type="button"
            aria-label="Macro"
            aria-current={navActiveTab === 'macro' ? 'page' : undefined}
            onClick={() => void selectBottomTab('macro')}
            className={bottomNavButtonClass(navActiveTab === 'macro')}
          >
            <Apple size={22} strokeWidth={navActiveTab === 'macro' ? 2.5 : 2} />
          </button>
          <button
            type="button"
            aria-label="Lift"
            aria-current={navActiveTab === 'lift' ? 'page' : undefined}
            onClick={() => void selectBottomTab('lift')}
            className={bottomNavButtonClass(navActiveTab === 'lift')}
          >
            <Dumbbell size={22} strokeWidth={navActiveTab === 'lift' ? 2.5 : 2} />
          </button>
        </div>
      </nav>

      <div
        className={`fixed inset-0 z-50 flex transition-all duration-300 ${
          sidebarOpen ? 'pointer-events-auto' : 'pointer-events-none'
        }`}
      >
        <button
          type="button"
          aria-label="Close menu"
          className={`absolute inset-0 bg-black/60 transition-all duration-300 border-0 cursor-default ${
            sidebarOpen ? 'opacity-100 backdrop-blur-sm' : 'opacity-0'
          }`}
          onClick={() => setSidebarOpen(false)}
        />
        <div
          className={`relative w-[220px] bg-neutral-900 h-full border-r border-neutral-800 flex flex-col shadow-2xl transition-transform duration-300 ease-out ${
            sidebarOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <div className="flex flex-col p-3 pt-8 space-y-4 flex-1 overflow-y-auto">
            <button
              type="button"
              onClick={() => {
                void setTab('habits')
                setSidebarOpen(false)
              }}
              className="flex items-center gap-3 px-3 py-3 w-full text-left font-black uppercase tracking-widest text-xs text-white hover:bg-neutral-800 rounded-xl"
            >
              <Target className="w-4 h-4 text-emerald-400" /> Goals
            </button>
            <button
              type="button"
              onClick={() => {
                void setTab('macro')
                setSidebarOpen(false)
              }}
              className="flex items-center gap-3 px-3 py-3 w-full text-left font-black uppercase tracking-widest text-xs text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-xl"
            >
              <Apple className="w-4 h-4 text-emerald-400" /> Diet
            </button>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  void persistAppState({ selected_tab: 'lift', lift_sub_route: 'workout' })
                  setSidebarOpen(false)
                }}
                className="flex items-center gap-3 px-3 py-3 w-full text-left font-black uppercase tracking-widest text-xs text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-xl"
              >
                <Dumbbell className="w-4 h-4 text-emerald-400" /> Lift
              </button>
              <button
                type="button"
                onClick={() => {
                  void persistAppState({ selected_tab: 'lift', lift_sub_route: 'plan' })
                  setSidebarOpen(false)
                }}
                className="flex items-center gap-3 pl-8 pr-3 py-2 w-full text-left font-black uppercase tracking-widest text-xs text-neutral-500 hover:text-neutral-300 hover:bg-neutral-800 rounded-xl"
              >
                <ClipboardList className="w-3.5 h-3.5" /> Plan
              </button>
              <button
                type="button"
                onClick={() => {
                  void persistAppState({ selected_tab: 'lift', lift_sub_route: 'log' })
                  setSidebarOpen(false)
                }}
                className="flex items-center gap-3 pl-8 pr-3 py-2 w-full text-left font-black uppercase tracking-widest text-xs text-neutral-500 hover:text-neutral-300 hover:bg-neutral-800 rounded-xl"
              >
                <Notebook className="w-3.5 h-3.5" /> Log
              </button>
            </div>
          </div>
          <div className="mt-auto p-3 border-t border-neutral-800">
            <button
              type="button"
              onClick={() => {
                void openSettings()
                setSidebarOpen(false)
              }}
              className="flex items-center gap-3 px-3 py-4 w-full text-left font-black uppercase tracking-widest text-xs text-neutral-400 hover:bg-neutral-800 hover:text-white rounded-xl"
            >
              <SettingsIcon className="w-4 h-4" /> Settings
            </button>
          </div>
        </div>
      </div>

      {liftAssumptionPrompt ? (
        <Suspense fallback={null}>
          <LiftAssumptionModal
            dayName={liftAssumptionPrompt.dayName}
            localDate={liftAssumptionPrompt.localDate}
            busy={liftAssumptionBusy}
            onNo={() => void dismissLiftAssumptionPrompt()}
            onSubmit={() => void submitLiftAssumptionPrompt()}
          />
        </Suspense>
      ) : dietPrompt ? (
        <Suspense fallback={null}>
          <DietTargetBandModal
            prompt={dietPrompt}
            busy={dietPromptBusy}
            error={dietPromptError}
            onNo={() => void answerDietTargetBandPrompt(false)}
            onYes={() => void answerDietTargetBandPrompt(true)}
          />
        </Suspense>
      ) : null}
      </div>
      </Suspense>
      ) : null}
      {showLoading ? <AppLoadingScreen /> : null}
    </>
  )
}
