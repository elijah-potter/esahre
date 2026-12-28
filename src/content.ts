import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { clearBatchList, syncBatchList } from './batch.ts'
import styles from './review.css?inline'
import { type Action, prUrl, type View } from './review.ts'

const reviewLabels: Record<View['phase'], string> = {
  idle: 'Review with Hermes',
  running: 'Reviewing…',
  retry: 'Retry',
  failed: 'Start new review',
  complete: 'Review again',
}

const markdown = new Marked({
  renderer: { html: () => '', image: () => '' },
})

/** Render untrusted model output without active HTML, remote media or unsafe links. */
function answer(text: string): DocumentFragment {
  // A model sometimes wraps the whole review in a Markdown code block.
  const tokens = markdown.lexer(text.trim())
  const [wrapper] = tokens
  if (tokens.length === 1 && wrapper.type === 'code' && /^(?:markdown|md)$/i.test(wrapper.lang ?? '')) {
    text = wrapper.text
  }
  const html = markdown.parse(text, { async: false })
  const result = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      'p',
      'br',
      'a',
      'ul',
      'li',
      'ol',
      'strong',
      'em',
      'pre',
      'code',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'del',
      'hr',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
    ],
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOW_DATA_ATTR: false,
  })
  if (!result) throw new Error('Unable to sanitize Markdown.')
  for (const link of result.querySelectorAll('a')) {
    if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '')) link.removeAttribute('href')
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }
  return result
}

function place(host: HTMLElement, anchor: Element, column: boolean) {
  host.classList.toggle('hermes-pr-review-column', column)
  if (host.previousElementSibling !== anchor) anchor.after(host)
}

/** One mount owns its timer. A response for a detached PR cannot update the next PR. */
function mount(pr: string, anchor: Element, column: boolean) {
  const host = document.createElement('aside')
  host.setAttribute('aria-label', 'Hermes review')
  const root = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = styles
  const heading = document.createElement('h2')
  heading.className = 'panel-title'
  heading.textContent = 'Hermes review'
  const row = document.createElement('div')
  const note = document.createElement('span')
  note.setAttribute('role', 'status')
  const result = document.createElement('article')
  result.setAttribute('aria-label', 'Hermes review')
  result.hidden = true
  let timer: number | undefined
  let busy = false

  function button(action: Action, label: string) {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = action
    el.textContent = label
    el.hidden = action !== 'review'
    el.addEventListener('click', (event) => {
      if (event.isTrusted && !el.disabled) void send(action)
    })
    row.append(el)
    return el
  }
  const review = button('review', reviewLabels.idle)
  const open = button('open', 'Open session')
  const options = button('settings', 'Settings')
  row.append(note)
  root.append(style, heading, row, result)
  place(host, anchor, column)

  function statusText(view: View) {
    if (view.phase === 'complete' && view.savedAt) {
      const saved = new Date(view.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
      return `Saved ${saved}. Review again after new commits.`
    }
    return 'message' in view && view.message !== 'Reviewing…' ? view.message : ''
  }

  function display(view: View, poll = true) {
    const running = view.phase === 'running'
    const failed = view.phase === 'failed' || view.phase === 'retry'
    review.disabled = running
    review.textContent = reviewLabels[view.phase]
    review.setAttribute('aria-busy', String(running))
    options.hidden = !failed
    open.hidden = result.hidden = view.phase !== 'complete'
    note.textContent = statusText(view)
    note.className = failed ? 'error' : ''
    result.replaceChildren()
    if (view.phase === 'complete') {
      try {
        result.append(answer(view.text))
      } catch {
        result.textContent = view.text
      }
    }
    if (running && poll) timer = window.setTimeout(() => void send('status'), 2500)
  }

  async function send(action: Action) {
    if (busy || !host.isConnected || pr !== prUrl(location.href)) return
    busy = true
    if (action === 'review') {
      if (!result.hidden) action = 'again'
      display({ phase: 'running', message: 'Reviewing…' }, false)
    }
    try {
      const view = (await chrome.runtime.sendMessage({ action, pr })) as View
      if (!host.isConnected || pr !== prUrl(location.href)) return
      if (action === 'open' || action === 'settings') {
        note.textContent = statusText(view)
      } else display(view)
    } catch {
      if (host.isConnected) display({ phase: 'retry', message: 'Refresh the page to reconnect the extension.' })
    } finally {
      busy = false
    }
  }
  void send('status')
  return {
    pr,
    host,
    remove: () => {
      clearTimeout(timer)
      host.remove()
    },
  }
}

const wide = window.matchMedia('(min-width: 1280px)')
let current: ReturnType<typeof mount> | undefined
function sync() {
  syncBatchList()
  const pr = prUrl(location.href)
  if (current && (!current.host.isConnected || current.pr !== pr)) {
    current.remove()
    current = undefined
  }
  if (!pr) return
  const sidebar =
    wide.matches && `${location.origin}${location.pathname.replace(/\/$/, '')}` === pr
      ? document.querySelector('#pr-conversation-sidebar[data-component="SplitPageLayout.Pane"]')?.parentElement
      : null
  const pane =
    sidebar?.matches('[data-position="end"]') &&
    sidebar.previousElementSibling?.matches('[data-component="SplitPageLayout.Content"]')
      ? sidebar
      : null
  const anchor =
    pane ??
    document.querySelector(
      '[data-telemetry-action="pull_requests.header.region"], #partial-discussion-header .gh-header-show',
    ) ??
    document.querySelector('[data-component="PageHeader"]:has(h1), main h1.gh-header-title, main h1')
  if (!anchor) return
  if (current) place(current.host, anchor, !!pane)
  else current = mount(pr, anchor, !!pane)
}

const observer = new MutationObserver(sync)
function watch() {
  observer.observe(document.documentElement, { subtree: true, childList: true })
  wide.addEventListener('change', sync)
  sync()
}
window.addEventListener('pagehide', () => {
  observer.disconnect()
  wide.removeEventListener('change', sync)
  clearBatchList()
  current?.remove()
  current = undefined
})
window.addEventListener('pageshow', watch)
window.addEventListener('popstate', sync)
document.addEventListener('turbo:load', sync)
watch()
