import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from './supabase'
import { useToast } from './toast'
import { onForeground } from './lib/foreground'
import { HEAT_WEEKS, HISTORY_LIMIT, exportUrls, groupOf, parseImport, runPhase, toEntries, type Change, type DbUrl, type Entry, type GroupMeta, type HealthRecord, type RunInfo, type RunRecord, type UrlRow } from './lib/watchlist'

export type Data = { health: Record<string, HealthRecord>; runs: RunRecord[]; freq: Record<string, string[]>; groupFreq: Record<string, string[]>; entries: Entry[]; changes: Change[]; changesTotal: number; updated: string | null; metas: GroupMeta[]; groupsReady: boolean; hintsError?: string }
export type Load = { state: 'loading' } | { state: 'denied' } | { state: 'error'; message: string } | { state: 'ready'; data: Data }

export type CheckState = { state: 'idle' | 'busy' | 'waiting' | 'running' | 'success' | 'failed' | 'timeout'; url?: string } | { state: 'error'; message: string }

type SnapshotHint = { url: string; chars: number; js_hint: boolean; has_history: boolean; js_enabled: boolean }

async function loadHints(): Promise<{ data: SnapshotHint[]; error: string | null }> {
  const all: SnapshotHint[] = []
  for (;;) {
    const page = await supabase.rpc('watchlist_snapshot_hints').order('url').range(all.length, all.length + 999)
    if (page.error) return { data: [], error: page.error.message }
    const rows = (page.data ?? []) as SnapshotHint[]
    all.push(...rows)
    if (rows.length < 1000) return { data: all, error: null }
  }
}

async function load(): Promise<Load> {
  const admin = await supabase.from('watchlist_admins').select('user_id').maybeSingle()
  if (admin.error) return { state: 'error', message: admin.error.message }
  if (!admin.data) return { state: 'denied' }
  const since = new Date(Date.now() - HEAT_WEEKS * 7 * 86_400_000).toISOString()
  const [urls, status, history, groupRows, freqRows, runRows, healthRow, hints] = await Promise.all([
    supabase.from('watchlist_urls').select('url, name, grp, active, options, created_at').order('position').order('id'),
    supabase.from('watchlist_state').select('value, updated_at').eq('key', 'status').maybeSingle(),
    supabase.from('watchlist_history').select('id, name, url, grp, time, diff, extra, summary', { count: 'exact' }).order('id', { ascending: false }).limit(HISTORY_LIMIT),
    supabase.from('watchlist_groups').select('name, position, color, icon'),
    supabase.from('watchlist_history').select('url, time, grp').gte('created_at', since).order('id', { ascending: false }).limit(5000),
    supabase.from('watchlist_state').select('value').eq('key', 'runs').maybeSingle(),
    supabase.from('watchlist_state').select('value').eq('key', 'health').maybeSingle(),
    loadHints(),
  ])
  const failed = urls.error ?? status.error ?? history.error
  if (failed) return { state: 'error', message: failed.message }
  const health = (healthRow.data?.value && !Array.isArray(healthRow.data.value) ? healthRow.data.value : {}) as Record<string, HealthRecord>
  const hintMap = new Map(hints.data.map((h) => [h.url, h]))
  return {
    state: 'ready',
    data: {
      entries: toEntries((urls.data ?? []) as UrlRow[], status.data?.value ?? {}).map((e) => ({
        ...e, successfulChecks: (health[e.url]?.h ?? '').split('').filter((v) => v === 'o').length,
        snapshotChars: hintMap.get(e.url)?.chars, jsHint: hintMap.get(e.url)?.js_hint, hasHistory: hintMap.get(e.url)?.has_history, jsEnabled: hintMap.get(e.url)?.js_enabled,
      })),
      changes: (history.data ?? []) as Change[],
      // Total number of stored changes (not capped by HISTORY_LIMIT) for the header badge.
      changesTotal: history.count ?? history.data?.length ?? 0,
      updated: status.data?.updated_at ?? null,
      runs: Array.isArray(runRows.data?.value) ? (runRows.data.value as RunRecord[]) : [],
      health,
      freq: ((freqRows.data ?? []) as { url: string; time: string }[]).reduce<Record<string, string[]>>((acc, r) => { (acc[r.url] ??= []).push(r.time); return acc }, {}),
      groupFreq: ((freqRows.data ?? []) as { grp: string | null; time: string }[]).reduce<Record<string, string[]>>((acc, r) => { (acc[groupOf(r.grp)] ??= []).push(r.time); return acc }, {}),
      metas: (groupRows.data ?? []) as GroupMeta[],
      groupsReady: !groupRows.error,
      hintsError: hints.error ?? undefined,
    },
  }
}

/** Loads the data and provides all actions with side effects (start check run, export, import, delete). */
export function useWatchlist() {
  const notify = useToast()
  const [result, setResult] = useState<Load>({ state: 'loading' })
  const [check, setCheck] = useState<CheckState>({ state: 'idle' })
  const [baseline, setBaseline] = useState<number | null>(null)
  const requestId = useRef(0)
  const hasData = useRef(false)
  const reload = useCallback((background = false) => {
    const id = ++requestId.current
    const finish = (next: Load) => {
      if (id !== requestId.current) return
      if (background && hasData.current && next.state === 'error') {
        notify(`Refresh failed: ${next.message}`, { kind: 'error' })
        return
      }
      hasData.current = next.state === 'ready'
      setResult(next)
    }
    void load().then(finish).catch((error: unknown) => finish({ state: 'error', message: error instanceof Error ? error.message : String(error) }))
  }, [notify])
  useEffect(() => {
    reload()
    return () => { requestId.current++ }
  }, [reload])
  useEffect(() => onForeground(
    () => reload(true),
    (error) => notify(`App lifecycle listener failed: ${error instanceof Error ? error.message : String(error)}`, { kind: 'error' }),
  ), [reload, notify])

  // Poll the run status every 5 s until the run is done (max. 10 minutes)
  useEffect(() => {
    if (baseline === null) return
    let stale = false
    const started = Date.now()
    const tick = async () => {
      if (stale) return
      if (Date.now() - started > 600_000) { setCheck({ state: 'timeout' }); return setBaseline(null) }
      const { data: res } = await supabase.functions.invoke('watchlist-trigger-check', { body: { action: 'status' } })
      if (stale) return
      const run = (res?.run ?? null) as RunInfo | null
      const phase = runPhase(run, baseline)
      if (phase === 'success' || phase === 'failed') {
        setCheck({ state: phase, url: run?.url })
        setBaseline(null)
        reload()
        return
      }
      setCheck({ state: phase, url: run?.url })
      timer = setTimeout(() => void tick(), 5000)
    }
    let timer = setTimeout(() => void tick(), 4000)
    return () => { stale = true; clearTimeout(timer) }
  }, [baseline, reload])

  const checkNow = async (target?: { url?: string; urls?: string[]; group?: string }) => {
    setCheck({ state: 'busy' })
    const { data: res, error } = await supabase.functions.invoke('watchlist-trigger-check', { body: target ?? {} })
    if (error || res?.error) {
      const body = await (error as { context?: Response } | null)?.context?.json?.().catch(() => null)
      return setCheck({ state: 'error', message: res?.error ?? body?.error ?? error?.message ?? 'Unknown error' })
    }
    setBaseline(res?.baseline ?? 0)
    setCheck({ state: res?.status === 'running' ? 'running' : 'waiting', url: res?.run?.url })
  }

  const download = async (format: 'yaml' | 'json') => {
    const { data: rows, error } = await supabase.from('watchlist_urls').select('url, name, grp, options').order('position').order('id')
    if (error) return notify(`Export failed: ${error.message}`, { kind: 'error' })
    const blob = new Blob([exportUrls((rows ?? []) as DbUrl[], format)], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `watchlist-urls.${format}`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const upload = async (file: File | undefined) => {
    if (!file) return
    const { data: have, error } = await supabase.from('watchlist_urls').select('url')
    if (error) return notify(`Import failed: ${error.message}`, { kind: 'error' })
    const parsed = parseImport(await file.text(), (have ?? []).map((r) => r.url as string))
    const note = [`${parsed.rows.length} new, ${parsed.skipped} already present.`, ...parsed.errors.slice(0, 5)].join(' ')
    if (parsed.rows.length === 0) return notify(`Nothing to import. ${note}`)
    const { error: failed } = await supabase.from('watchlist_urls').insert(parsed.rows)
    if (failed) return notify(`Import failed: ${failed.message}`, { kind: 'error' })
    const urls = parsed.rows.map((r) => r.url)
    notify(`Imported: ${note}`, { action: { label: 'Undo', run: async () => {
      const { error: e } = await supabase.from('watchlist_urls').delete().in('url', urls)
      if (e) notify(`Undo failed: ${e.message}`, { kind: 'error' })
      reload()
    } } })
    reload()
  }

  // No confirmation dialog: the row is saved beforehand and can be restored via “Undo”.
  const remove = async (e: Entry) => {
    const { data: saved, error: readError } = await supabase.from('watchlist_urls').select('url, name, grp, active, position, options').eq('url', e.url).maybeSingle()
    if (readError || !saved) return notify(`Delete failed: ${readError?.message ?? 'URL not found'}`, { kind: 'error' })
    const { error } = await supabase.from('watchlist_urls').delete().eq('url', e.url)
    if (error) return notify(`Delete failed: ${error.message}`, { kind: 'error' })
    notify(`“${e.name}” deleted.`, { action: { label: 'Undo', run: async () => {
      const { error: restoreError } = await supabase.from('watchlist_urls').insert(saved)
      if (restoreError) notify(`Restore failed: ${restoreError.message}`, { kind: 'error' })
      reload()
    } } })
    reload()
  }

  return { result, check, reload, checkNow, download, upload, remove }
}
