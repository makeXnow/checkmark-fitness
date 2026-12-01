import type { MacroDayItem } from '../types/domain'

type TimestampedEntry = Pick<MacroDayItem, 'timestamp'>

export function diaryEntryTime(entry: TimestampedEntry): number {
  const timestamp = entry.timestamp
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0
}

export function compareDiaryEntryTime(a: TimestampedEntry, b: TimestampedEntry): number {
  return diaryEntryTime(a) - diaryEntryTime(b)
}
