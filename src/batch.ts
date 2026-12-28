import styles from './review.css?inline'
import { type BatchReply, batchLimit, type ListState, prListRepo, prUrl } from './review.ts'

const labels: Record<ListState, string> = {
  idle: '',
  queued: 'Queued',
  submitting: 'Check status',
  running: 'Reviewing',
  complete: 'Review ready',
  failed: 'Review failed',
}
const isBlocked = (state: ListState) => state === 'queued' || state === 'running' || state === 'complete'
const titleLinks = 'a[data-testid="listitem-title-link"], .js-issue-row a[id$="_link"]'

function shadow(host: HTMLElement, css: string) {
  const root = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = css
  root.append(style)
  return root
}

function mountList(repo: string, anchor: Element) {
  const host = document.createElement('div')
  const root = shadow(host, styles)
  const row = document.createElement('div')
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = 'Review selected'
  const note = document.createElement('span')
  note.setAttribute('role', 'status')
  row.append(button, note)
  root.append(row)
  anchor.before(host)
  const rows = new Map<string, ReturnType<typeof mountRow>>()
  let busy = false
  let reading = false
  let revision = 0

  function selection() {
    return [...rows.values()].filter(({ box }) => box.checked && !box.disabled)
  }

  function updateButtons() {
    const count = selection().length
    button.disabled = busy || count === 0 || count > batchLimit
    note.textContent =
      count > batchLimit
        ? `Select up to ${batchLimit} PRs.`
        : count
          ? `${count} selected`
          : 'Select pull requests to review with Hermes.'
  }

  function mountRow(pr: string, link: HTMLAnchorElement) {
    const marker = document.createElement('span')
    const view = shadow(
      marker,
      `:host{display:inline-flex;vertical-align:middle;align-items:center} input{margin:0 .45em 0 0;accent-color:var(--fgColor-accent,#0969da)} span{color:var(--fgColor-muted,#59636e);font:500 12px/1.5 system-ui;white-space:nowrap;margin-right:.5em} [hidden]{display:none}`,
    )
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.setAttribute('aria-label', `Review PR #${pr.split('/').at(-1)}`)
    box.addEventListener('change', updateButtons)
    const badge = document.createElement('span')
    badge.hidden = true
    view.append(box, badge)
    link.before(marker)
    return { pr, link, marker, box, badge }
  }

  function apply(reply: BatchReply) {
    for (const [pr, state] of Object.entries(reply.states)) {
      const entry = rows.get(pr)
      if (!entry) continue
      entry.box.disabled = isBlocked(state)
      if (entry.box.disabled) entry.box.checked = false
      entry.badge.textContent = labels[state]
      entry.badge.hidden = !labels[state]
    }
    button.disabled = busy || !selection().length || selection().length > batchLimit
  }

  async function refresh() {
    if (busy || reading || !host.isConnected) return
    const started = revision
    reading = true
    try {
      const prs = [...rows.keys()]
      for (let i = 0; i < prs.length; i += batchLimit) {
        const reply = (await chrome.runtime.sendMessage({
          action: 'batch-status',
          prs: prs.slice(i, i + batchLimit),
        })) as BatchReply
        if (!host.isConnected || started !== revision || busy) return
        const count = selection().length
        apply(reply)
        if (selection().length !== count) updateButtons()
      }
    } catch {
      /* A reload reconnects an updated extension. */
    } finally {
      reading = false
    }
  }

  button.addEventListener('click', async (event) => {
    if (!event.isTrusted || button.disabled || !host.isConnected || prListRepo(location.href) !== repo) return
    const prs = selection().map((entry) => entry.pr)
    busy = true
    revision++
    button.disabled = true
    note.textContent = 'Queueing reviews…'
    try {
      const reply = (await chrome.runtime.sendMessage({ action: 'batch-start', prs })) as BatchReply
      if (!host.isConnected) return
      apply(reply)
      note.textContent =
        reply.message ??
        (reply.queued ? `${reply.queued} queued. Results appear on each PR.` : 'No new reviews were needed.')
    } catch {
      note.textContent = 'Could not queue reviews. Refresh the page and retry.'
    } finally {
      busy = false
      button.disabled = !selection().length || selection().length > batchLimit
      void refresh()
    }
  })

  const timer = window.setInterval(() => void refresh(), 4000)
  updateButtons()
  return {
    repo,
    anchor,
    host,
    sync(links: Map<string, HTMLAnchorElement>) {
      let changed = false
      for (const [pr, entry] of rows) {
        if (links.get(pr) === entry.link && entry.marker.isConnected) continue
        entry.marker.remove()
        rows.delete(pr)
        changed = true
      }
      for (const [pr, link] of links) {
        if (rows.has(pr)) continue
        rows.set(pr, mountRow(pr, link))
        changed = true
      }
      if (changed) {
        updateButtons()
        void refresh()
      }
    },
    remove() {
      clearInterval(timer)
      for (const { marker } of rows.values()) marker.remove()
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
  const anchor = first?.closest('ul[role="list"]') ?? first?.closest('.js-issue-row')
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
