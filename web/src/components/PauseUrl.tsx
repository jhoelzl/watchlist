import { useState } from 'react'
import { supabase } from '../supabase'
import type { Entry } from '../lib/watchlist'

export async function pauseUrl(url: string): Promise<string | null> {
  const { data, error } = await supabase.from('watchlist_urls').update({ active: false }).eq('url', url).select('url')
  return error?.message ?? (data?.length ? null : 'No change saved. The URL may have been removed or the update policy is missing.')
}

export function PauseUrl({ entry, onPaused }: { entry: Entry | undefined; onPaused: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!entry) return <span className="muted">This URL is no longer monitored.</span>
  if (entry.active === false) return <span className="muted">Paused</span>

  const pause = async () => {
    setBusy(true)
    setError('')
    try {
      const failure = await pauseUrl(entry.url)
      if (failure) setError(failure)
      else onPaused()
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <span>
      <button className="btn" type="button" disabled={busy} onClick={() => void pause()} aria-label={`Pause ${entry.name}`}>{busy ? 'Pausing …' : 'Pause URL'}</button>
      {error && <span className="error" role="alert"> Pause failed: {error}</span>}
    </span>
  )
}
