// Global reusable middle-ellipsis file path display utility.
// Dynamically calculates ellipsis position from available pixel width (never fixed character count),
// preserves drive/root + leading project segment + trailing filename/directory,
// keeps full path in title & clipboard copy, and leaves underlying stored paths untouched.

const ELLIPSIS = '…'

/**
 * Pure width-driven middle-ellipsis formatter (unit-testable with any measureWidth function).
 */
export function formatMiddleEllipsisPath(
  fullPath: string,
  maxWidthPx: number,
  measureWidth: (text: string) => number
): string {
  if (!fullPath) return ''
  if (!Number.isFinite(maxWidthPx) || maxWidthPx <= 0) return fullPath
  if (measureWidth(fullPath) <= maxWidthPx) return fullPath

  const sep = fullPath.includes('\\') ? '\\' : '/'
  const isUnc = fullPath.startsWith('\\\\')
  const driveMatch = fullPath.match(/^[A-Za-z]:[\\/]/)
  const rootPrefix = isUnc ? '\\\\' : driveMatch ? driveMatch[0] : fullPath.startsWith('/') ? '/' : ''
  const rest = fullPath.slice(rootPrefix.length)
  const segments = rest.split(/[\\/]+/).filter(Boolean)

  // 1. Segment-aware middle ellipsis: prioritize root + leading segments and trailing leaf segment(s)
  if (segments.length >= 2) {
    const leaf = segments[segments.length - 1]!
    const makeCandidate = (headCount: number, tailCount: number): string => {
      const head = segments.slice(0, headCount).join(sep)
      const tail = segments.slice(segments.length - tailCount).join(sep)
      const left = head ? `${rootPrefix}${head}${sep}` : rootPrefix
      return `${left}${ELLIPSIS}${sep}${tail}`
    }

    // Try maximizing total kept segments (preferring at least 1 head + 1 tail)
    let best: string | null = null
    let bestScore = -1
    for (let headCount = 1; headCount < segments.length; headCount++) {
      for (let tailCount = 1; headCount + tailCount < segments.length; tailCount++) {
        const cand = makeCandidate(headCount, tailCount)
        if (measureWidth(cand) <= maxWidthPx) {
          // Slight preference for keeping the leaf + parent or root + project + leaf
          const score = headCount * 10 + tailCount * 11
          if (score > bestScore) {
            bestScore = score
            best = cand
          }
        }
      }
    }
    if (best) return best

    // Try root + ellipsis + leaf (e.g. E:\…\ai-bridge-artifacts)
    const rootAndLeaf = `${rootPrefix}${ELLIPSIS}${sep}${leaf}`
    if (measureWidth(rootAndLeaf) <= maxWidthPx) return rootAndLeaf
  }

  // 2. Character-level binary search fallback (still middle-ellipsis, keeping start + end/extension!)
  const ellipsisW = measureWidth(ELLIPSIS)
  if (ellipsisW >= maxWidthPx) return ELLIPSIS

  let lo = 1
  let hi = fullPath.length - 1
  let bestChar = `${fullPath.slice(0, 1)}${ELLIPSIS}${fullPath.slice(-1)}`
  while (lo <= hi) {
    const totalKeep = (lo + hi) >> 1
    // Allocate ~45% to start (drive/project) and ~55% to end (filename/extension)
    const startLen = Math.max(1, Math.floor(totalKeep * 0.45))
    const endLen = Math.max(1, totalKeep - startLen)
    const cand = `${fullPath.slice(0, startLen)}${ELLIPSIS}${fullPath.slice(fullPath.length - endLen)}`
    if (measureWidth(cand) <= maxWidthPx) {
      bestChar = cand
      lo = totalKeep + 1
    } else {
      hi = totalKeep - 1
    }
  }
  return bestChar
}

let measureCanvas: HTMLCanvasElement | null = null
let sharedResizeObserver: ResizeObserver | null = null
const observedElements = new WeakSet<HTMLElement>()

function measureElementText(el: HTMLElement, text: string): number {
  if (typeof document === 'undefined') return text.length * 7
  if (!measureCanvas) measureCanvas = document.createElement('canvas')
  const ctx = measureCanvas.getContext('2d')
  if (!ctx) return text.length * 7
  const style = window.getComputedStyle(el)
  const font = style.font || `${style.fontWeight || '400'} ${style.fontSize || '12px'} ${style.fontFamily || 'sans-serif'}`
  ctx.font = font
  return ctx.measureText(text).width
}

export function updateMiddleEllipsisElement(el: HTMLElement): void {
  const fullPath = el.dataset.middlePath ?? ''
  if (!fullPath) return
  if (el.title !== fullPath) el.title = fullPath
  const width = el.clientWidth
  if (width <= 0) {
    el.textContent = fullPath
    return
  }
  // Leave a tiny 4px safety buffer against sub-pixel rounding
  const formatted = formatMiddleEllipsisPath(fullPath, Math.max(16, width - 4), (t) => measureElementText(el, t))
  if (el.textContent !== formatted) {
    el.textContent = formatted
  }
}

/**
 * Binds dynamic middle-ellipsis layout + full-path copy behavior to all `[data-middle-path]`
 * elements inside `root`. Safe to call after every innerHTML render.
 */
export function bindMiddleEllipsisPaths(root: ParentNode): void {
  if (typeof window === 'undefined') return
  if (!sharedResizeObserver && typeof ResizeObserver !== 'undefined') {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target instanceof HTMLElement) {
          updateMiddleEllipsisElement(entry.target)
        }
      }
    })
  }
  const nodes = root.querySelectorAll<HTMLElement>('[data-middle-path]')
  nodes.forEach((el) => {
    updateMiddleEllipsisElement(el)
    if (!observedElements.has(el)) {
      observedElements.add(el)
      sharedResizeObserver?.observe(el)
      el.addEventListener('copy', (event) => {
        const full = el.dataset.middlePath
        if (!full || !event.clipboardData) return
        event.preventDefault()
        event.clipboardData.setData('text/plain', full)
      })
    }
  })
}
