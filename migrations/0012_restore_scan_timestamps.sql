-- Earlier clients could replace a scan's logged time with its completion time.
-- Recover it from prior revisions of that same entry. The revision trigger
-- records the previous payload, and in-flight processing leases stay valid.
WITH scan_times AS MATERIALIZED (
  SELECT entry.device_id, entry.date_key, entry.entry_id,
         MIN(json_extract(history.payload_json, '$.timestamp')) AS logged_at
  FROM macro_entries AS entry
  JOIN macro_entry_history AS history USING (device_id, date_key, entry_id)
  WHERE entry.deleted_at IS NULL AND entry.processing_token IS NULL
    AND json_type(history.payload_json, '$.timestamp') IN ('integer', 'real')
    AND json_extract(history.payload_json, '$.timestamp') > 0
    AND (
      json_extract(entry.payload_json, '$.fromBarcode')
      OR json_extract(entry.payload_json, '$.fromPackagingScan')
      OR json_extract(entry.payload_json, '$.barcodeValue') IS NOT NULL
      OR json_extract(entry.payload_json, '$.scanImages') IS NOT NULL
      OR json_extract(entry.payload_json, '$.packagingSnapshot') IS NOT NULL
    )
  GROUP BY entry.device_id, entry.date_key, entry.entry_id
)
UPDATE macro_entries AS entry
SET payload_json = json_set(entry.payload_json, '$.timestamp', scan_times.logged_at),
    revision = entry.revision + 1,
    updated_at = MAX(entry.updated_at + 1, unixepoch('now') * 1000)
FROM scan_times
WHERE (entry.device_id, entry.date_key, entry.entry_id) =
      (scan_times.device_id, scan_times.date_key, scan_times.entry_id)
  AND scan_times.logged_at < json_extract(entry.payload_json, '$.timestamp');

-- Clients reload their diary on the next sync, including previously cached days.
UPDATE macro_bundle
SET updated_at = MAX(updated_at + 1, unixepoch('now') * 1000)
WHERE device_id IN (SELECT device_id FROM macro_diary_days);
