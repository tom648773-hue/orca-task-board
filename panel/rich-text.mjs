import { externalLink, node } from './view.mjs'
import { inlineMedia } from './media.mjs'

const richTags = new Set([
  'p', 'div', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup',
  'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'
])
const droppedRichTags = new Set([
  'script', 'style', 'template', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript'
])
/** 保留安全的富文本结构。媒体必须通过本地预览控件渲染，不复制原 HTML 的事件或播放器。 */
function richChildren(source, baseUrl, scope, insideLink = false) {
  const fragment = document.createDocumentFragment()
  for (const child of source.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      fragment.append(child.textContent)
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE || droppedRichTags.has(child.localName)) {
      continue
    }
    const tag = child.localName
    if (tag === 'img' || tag === 'video' || tag === 'a') {
      const preview = inlineMedia(child, baseUrl, scope)
      if (preview) {
        fragment.append(preview)
        continue
      }
    }
    // TAPD 常用链接包裹缩略图，避免点击预览时同时打开外部网页。
    const link = tag === 'a' && !insideLink && !child.querySelector('img, video')
      ? externalLink(child.getAttribute('href'), baseUrl) : null
    const children = richChildren(child, baseUrl, scope, insideLink || Boolean(link))
    const displayTag = tag === 'h1' || tag === 'h2' ? 'h4' : tag
    // Recreate allowed elements and copy only explicitly validated attributes.
    const element = link ?? (richTags.has(displayTag) ? document.createElement(displayTag) : null)
    if (!element) {
      fragment.append(children)
      continue
    }
    if (tag === 'td' || tag === 'th') {
      for (const attr of ['colspan', 'rowspan']) {
        const span = child.getAttribute(attr)
        if (span && /^[1-9]\d{0,2}$/.test(span)) {
          element.setAttribute(attr, span)
        }
      }
    }
    element.append(children)
    if (tag === 'table') {
      const scroll = node('div', '', 'detail-table')
      scroll.tabIndex = 0
      scroll.setAttribute('role', 'region')
      scroll.setAttribute('aria-label', '表格')
      scroll.append(element)
      fragment.append(scroll)
    } else {
      fragment.append(element)
    }
  }
  return fragment
}

/** 只含媒体而没有正文的工单也要保留预览入口，不能当作空描述。 */
export function richText(content, baseUrl, scope, empty = '暂无描述。') {
  const template = document.createElement('template')
  template.innerHTML = content ?? ''
  const result = richChildren(template.content, baseUrl, scope)
  if (!result.textContent.trim() && !result.querySelector('.media-open')) {
    return node('p', empty, 'muted')
  }
  return template.content.childElementCount
    ? result
    : node('p', result.textContent, 'text-block')
}
