import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import styles from './review.css?inline'
import { type Action, prListUrl, prUrl, type View } from './review.ts'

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

function answer(text: string): DocumentFragment {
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

const triageLabels: typeof reviewLabels = {
  idle: 'Triage all',
  running: 'Triaging…',
  retry: 'Retry',
  failed: 'Start new triage',
  complete: 'Triage again',
}

export function mountPanel(target: string, triage = false) {
  const title = triage ? 'Hermes triage' : 'Hermes review'
  const labels = triage ? triageLabels : reviewLabels
  const activeUrl = triage ? prListUrl : prUrl
  const context = triage ? { triage: target } : { pr: target }
  const host = document.createElement('aside')
  host.setAttribute('aria-label', title)
  const root = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = styles
  const heading = document.createElement('h2')
  heading.className = 'panel-title'
  heading.textContent = title
  const row = document.createElement('div')
  const note = document.createElement('span')
  note.setAttribute('role', 'status')
  const result = document.createElement('article')
  result.setAttribute('aria-label', title)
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
  const review = button('review', labels.idle)
  const open = button('open', 'Open session')
  const options = button('settings', 'Settings')
  row.append(note)
  root.append(style, heading, row, result)

  function statusText(view: View) {
    if (view.phase === 'complete' && view.savedAt) {
      const saved = new Date(view.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
      return triage ? `Saved ${saved}.` : `Saved ${saved}. Review again after new commits.`
    }
    return 'message' in view && view.message !== 'Reviewing…' ? view.message : ''
  }

  function display(view: View, poll = true) {
    const running = view.phase === 'running'
    const failed = view.phase === 'failed' || view.phase === 'retry'
    review.disabled = running
    review.textContent = labels[view.phase]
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
    if (busy || !host.isConnected || target !== activeUrl(location.href)) return
    busy = true
    if (action === 'review') {
      if (!result.hidden) action = 'again'
      display({ phase: 'running', message: 'Reviewing…' }, false)
    }
    try {
      const view = (await chrome.runtime.sendMessage({ action, ...context })) as View
      if (!host.isConnected || target !== activeUrl(location.href)) return
      if (action === 'open' || action === 'settings') {
        note.textContent = statusText(view)
      } else display(view)
    } catch {
      if (host.isConnected) display({ phase: 'retry', message: 'Refresh the page to reconnect the extension.' })
    } finally {
      busy = false
    }
  }
  return {
    host,
    display,
    send,
    remove: () => {
      clearTimeout(timer)
      host.remove()
    },
  }
}
