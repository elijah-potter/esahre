import { mount, unmount } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import { isBusy, type ListState, type SessionView } from '../protocol.ts'
import { batchLimit, prListRepo, prUrl, type ReviewChoice } from '../review.ts'
import BatchRow from './BatchRow.svelte'
import BatchToolbar from './BatchToolbar.svelte'
import { getBatchStatus, listSessions, startBatch } from './ProtocolClient.ts'
import { mountPanel, shadow } from './panel.ts'

const titleLinks = 'a[data-testid="listitem-title-link"], .js-issue-row a[id$="_link"]'

function mountList(repo: string, anchor: Element) {
  const host = document.createElement('div')
  const rows = new SvelteMap<string, ReturnType<typeof mountRow>>()
  const selection = () => [...rows.values()].filter(({ row }) => row.checked)
  const controls = $state({
    busy: false,
    message: '',
    get count() {
      return selection().length
    },
    get hasRows() {
      return rows.size > 0
    },
  })
  let reading = false
  let revision = 0
  const target = `${repo}/pulls`
  const isCurrent = () => host.isConnected && prListRepo(location.href) === repo
  let panel: ReturnType<typeof mountPanel> | undefined

  function showTriage(initial?: SessionView[]) {
    const next = mountPanel(target, true, initial)
    next.host.classList.add('hermes-pr-triage')
    next.host.tabIndex = -1
    anchor.before(next.host)
    panel = next
    return next
  }

  async function restoreTriage() {
    const { sessions, legacyActive } = await listSessions(target)
    if (isCurrent() && !panel && (sessions.length || legacyActive)) showTriage(legacyActive ? undefined : sessions)
  }

  function startTriage(choice: ReviewChoice) {
    if (!isCurrent()) return
    const current = panel ?? showTriage([])
    current.start(choice)
    current.host.focus()
  }

  function mountRow(pr: string, link: HTMLAnchorElement) {
    const marker = document.createElement('span')
    const root = shadow(
      marker,
      `:host{display:inline-flex;vertical-align:middle;align-items:center} input{margin:0 .45em 0 0;accent-color:var(--fgColor-accent,#0969da)} span{color:var(--fgColor-muted,#59636e);font:500 12px/1.5 system-ui;white-space:nowrap;margin-right:.5em} [hidden]{display:none}`,
    )
    const row = $state({ state: 'idle' as ListState, checked: false })
    function onselect(checked: boolean) {
      row.checked = checked && !isBusy(row.state)
      controls.message = ''
    }
    const component = mount(BatchRow, { target: root, props: { pr, row, onselect } })
    link.before(marker)
    return {
      pr,
      link,
      marker,
      row,
      remove() {
        void unmount(component)
        marker.remove()
      },
    }
  }

  function apply(states: Record<string, ListState>) {
    for (const [pr, state] of Object.entries(states)) {
      const row = rows.get(pr)?.row
      if (!row) continue
      row.state = state
      if (row.checked && isBusy(state)) {
        row.checked = false
        controls.message = ''
      }
    }
  }

  async function refresh() {
    if (controls.busy || reading || !isCurrent()) return
    const started = revision
    reading = true
    try {
      const prs = [...rows.keys()]
      for (let i = 0; i < prs.length; i += batchLimit) {
        const states = await getBatchStatus(prs.slice(i, i + batchLimit))
        if (!isCurrent() || started !== revision || controls.busy) return
        apply(states)
      }
    } finally {
      reading = false
    }
  }

  const poll = () => void refresh().catch(() => undefined)

  async function start(choice: ReviewChoice) {
    if (controls.busy || !isCurrent()) return
    const prs = selection().map((entry) => entry.pr)
    controls.busy = true
    revision++
    try {
      const { queued, failed } = await startBatch(prs, choice)
      if (!isCurrent()) return
      const requested = new Set(prs)
      for (const { pr, row } of rows.values()) if (requested.has(pr)) row.checked = false
      const result = queued ? `${queued} queued. Results appear on each PR.` : 'No new reviews were queued.'
      controls.message = failed ? `${result} ${failed} could not be queued.` : result
    } catch (error) {
      if (isCurrent()) controls.message = error instanceof Error ? error.message : 'Could not queue reviews.'
    } finally {
      controls.busy = false
      poll()
    }
  }

  const toolbar = mount(BatchToolbar, {
    target: shadow(host),
    props: { controls, onreview: start, ontriage: startTriage },
  })
  anchor.before(host)
  void restoreTriage().catch(() => undefined)
  const timer = window.setInterval(poll, 4000)
  return {
    repo,
    anchor,
    host,
    sync(links: Map<string, HTMLAnchorElement>) {
      let changed = false
      for (const [pr, entry] of rows) {
        if (links.get(pr) === entry.link && entry.marker.isConnected) continue
        entry.remove()
        rows.delete(pr)
        changed = true
      }
      for (const [pr, link] of links) {
        if (rows.has(pr)) continue
        rows.set(pr, mountRow(pr, link))
        changed = true
      }
      if (changed) {
        controls.message = ''
        poll()
      }
    },
    remove() {
      clearInterval(timer)
      panel?.remove()
      for (const row of rows.values()) row.remove()
      void unmount(toolbar)
      host.remove()
    },
  }
}

let current: ReturnType<typeof mountList> | undefined
export function clearBatchList() {
  current?.remove()
  current = undefined
}

export function syncBatchList() {
  const repo = prListRepo(location.href)
  if (!repo) {
    clearBatchList()
    return
  }
  const links = new Map<string, HTMLAnchorElement>()
  for (const link of document.querySelectorAll<HTMLAnchorElement>(titleLinks)) {
    const pr = prUrl(link.href)
    if (pr?.toLowerCase().startsWith(`${repo}/pull/`)) links.set(pr, link)
  }
  const first = links.values().next().value
  const list = document.querySelector('[id$="-list-view-container"]:has([data-listview-component="items-list"])')
  const listRegion = list?.parentElement?.style.display === 'contents' ? list.parentElement : list
  const anchor =
    listRegion ??
    first?.closest('ul[role="list"]') ??
    first?.closest('.js-issue-row')?.parentElement ??
    document.querySelector('#repo-content-pjax-container')
  if (!anchor) {
    clearBatchList()
    return
  }
  if (!current || current.repo !== repo || current.anchor !== anchor || !current.host.isConnected) {
    clearBatchList()
    current = mountList(repo, anchor)
  }
  current.sync(links)
}
