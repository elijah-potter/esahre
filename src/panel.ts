import { mount, unmount } from 'svelte'
import ReviewPanel from './ReviewPanel.svelte'
import styles from './review.css?inline'
import type { View } from './review.ts'

export function shadow(host: HTMLElement, css = styles) {
  const root = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = css
  root.append(style)
  return root
}

export function mountPanel(target: string, triage = false, initial?: View) {
  const host = document.createElement('aside')
  host.setAttribute('aria-label', triage ? 'Hermes triage' : 'Hermes review')
  const panel = mount(ReviewPanel, {
    target: shadow(host),
    props: { host, target, triage, initial },
  })
  return {
    host,
    start: panel.start,
    remove() {
      void unmount(panel)
      host.remove()
    },
  }
}
