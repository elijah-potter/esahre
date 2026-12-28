import { hostPattern, isLocal, type SourceTab, splitOptions } from './review.ts'

/** Local Webapp sign-in belongs to a tab. Chrome duplicates it without exposing any credential. */
export async function openSession(tab: SourceTab, web: string, session: string) {
  const options = splitOptions(tab, web, session)
  if (!isLocal(web)) {
    await chrome.tabs.create(options)
    return
  }

  const candidates = await chrome.tabs.query({ windowId: tab.windowId, url: hostPattern(web) })
  const source = candidates.find((t) => t.url?.split(/[?#]/)[0].replace(/\/+$/, '') === web && !t.pendingUrl)
  if (source?.id == null) throw new Error('Open hermes webapp in this Chrome window, then select Open session again.')
  const copy = await chrome.tabs.duplicate(source.id)
  if (copy?.id == null) throw new Error('Chrome could not duplicate the Hermes tab.')
  const id = copy.id
  try {
    // createSplit needs adjacent tabs with matching groups and pin states. Move only the new copy.
    const original = await chrome.tabs.get(tab.id)
    if (copy.pinned !== original.pinned) await chrome.tabs.update(id, { pinned: original.pinned })
    if (copy.groupId !== original.groupId) {
      if (original.groupId === -1) await chrome.tabs.ungroup(id)
      else await chrome.tabs.group({ tabIds: id, groupId: original.groupId })
    }
    const [pr, chat] = await Promise.all([chrome.tabs.get(tab.id), chrome.tabs.get(id)])
    await chrome.tabs.move(id, { index: pr.index + (chat.index < pr.index ? 0 : 1) })
    await chrome.tabs.createSplit([tab.id, id])
    await chrome.tabs.update(id, { active: true, url: options.url })
  } catch (error) {
    await chrome.tabs.remove(id).catch(() => {})
    throw error
  }
}
