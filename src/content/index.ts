import { prUrl, seedUrl } from '../review.ts'
import { clearBatchList, syncBatchList } from './batch.svelte.ts'
import { mountPanel } from './panel.ts'

function place(host: HTMLElement, anchor: Element, column: boolean) {
  host.classList.toggle('hermes-pr-review-column', column)
  if (host.previousElementSibling !== anchor) anchor.after(host)
}

const wide = window.matchMedia('(min-width: 1280px)')
let current: (ReturnType<typeof mountPanel> & { pr: string }) | undefined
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
  else {
    current = { ...mountPanel(seedUrl(pr) ?? pr), pr }
    place(current.host, anchor, !!pane)
  }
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
