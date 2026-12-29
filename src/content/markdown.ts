import DOMPurify from 'dompurify'
import { Marked } from 'marked'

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
    TRUSTED_TYPES_POLICY: null,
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

export function renderAnswer(text: string) {
  return (node: HTMLElement) => {
    try {
      node.replaceChildren(answer(text))
    } catch {
      node.textContent = text
    }
  }
}
