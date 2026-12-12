import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Entry } from '../lib/watchlist'

const db = vi.hoisted(() => ({ select: vi.fn(), eq: vi.fn(), update: vi.fn(), from: vi.fn() }))
vi.mock('../supabase', () => ({ supabase: { from: db.from } }))

import { PauseUrl, pauseUrl } from './PauseUrl'
import { ChangesTab } from './ChangesTab'

const entry: Entry = { url: 'https://example.com/?a=1&b=2', name: 'Example', group: 'General', active: true, status: 'ok', checked: '', changed: '', error: '' }

beforeEach(() => {
  vi.clearAllMocks()
  db.from.mockReturnValue({ update: db.update })
  db.update.mockReturnValue({ eq: db.eq })
  db.eq.mockReturnValue({ select: db.select })
})

describe('pause URL', () => {
  it('updates only the selected URL and reports success', async () => {
    db.select.mockResolvedValue({ data: [{ url: entry.url }], error: null })
    expect(await pauseUrl(entry.url)).toBeNull()
    expect(db.from).toHaveBeenCalledWith('watchlist_urls')
    expect(db.update).toHaveBeenCalledWith({ active: false })
    expect(db.eq).toHaveBeenCalledWith('url', entry.url)
  })

  it('reports database errors and missing rows', async () => {
    db.select.mockResolvedValueOnce({ data: null, error: { message: 'denied' } })
    expect(await pauseUrl(entry.url)).toBe('denied')
    db.select.mockResolvedValueOnce({ data: [], error: null })
    expect(await pauseUrl(entry.url)).toContain('No change saved')
  })

  it('shows the action only for a monitored active URL', () => {
    const render = (value: Entry | undefined) => renderToStaticMarkup(createElement(PauseUrl, { entry: value, onPaused: () => {} }))
    expect(render(entry)).toContain('Pause URL')
    expect(render({ ...entry, active: false })).toContain('Paused')
    expect(render(undefined)).toContain('no longer monitored')
    expect(render(undefined)).not.toContain('<button')
  })

  it('offers the action in changes and for an email target outside loaded history', () => {
    const data = {
      health: {}, runs: [], freq: {}, groupFreq: {}, entries: [entry],
      changes: [{ id: 1, name: entry.name, url: entry.url, grp: null, time: '2026-01-01 12:00', diff: '+changed', extra: 0 }],
      changesTotal: 1, updated: null, metas: [], groupsReady: true,
    }
    const props = { data, pageUrl: null, setPageUrl: () => {}, query: '', group: '', period: '' as const, setPeriod: () => {}, target: '', onReload: () => {} }
    expect(renderToStaticMarkup(createElement(ChangesTab, props))).toContain('Pause URL')
    const targetHtml = renderToStaticMarkup(createElement(ChangesTab, { ...props, data: { ...data, changes: [] }, target: entry.url }))
    expect(targetHtml).toContain('Pause URL')
    expect(targetHtml).toContain('Example')
  })
})
