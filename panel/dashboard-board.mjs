/* global orca */
import { announce, byId, node } from './view.mjs'

const storageKey = 'task-board:board-order'
const tapdLayoutKey = 'task-board:tapd-local-layout'
const directions = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']

/** 保存任务摘要、原分组和本地列。来源进入另一阶段后，旧位置失效，不能遮住外部进展。 */
export function boardPositions(entries, rows, phase) {
  const current = new Map(rows.map(row => [row.key, phase(row)]))
  const positions = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.key !== 'string' || !Number.isInteger(entry.lane) || entry.lane < 0 || entry.lane > 3 ||
        !Number.isInteger(entry.origin) || entry.origin < 0 || entry.origin > 3) continue
    if (current.has(entry.key) && current.get(entry.key) !== entry.origin) continue
    positions.set(entry.key, { key: entry.key, lane: entry.lane, origin: entry.origin, order: positions.size })
  }
  return positions
}

/** 只重排目标列。以相邻可见卡片为锚点，筛选隐藏的卡片保持相对顺序，其他项目不被清空。 */
export function moveCard(positions, rows, phase, key, lane, before, after) {
  const byKey = new Map(rows.map(row => [row.key, row]))
  const retained = [...positions.values()].filter(item => item.key !== key && (!byKey.has(item.key) || item.lane !== lane))
  const column = ordered(rows.filter(row => row.key !== key && (positions.get(row.key)?.lane ?? phase(row)) === lane), positions)
    .map(row => ({ key: row.key, lane, origin: phase(row) }))
  const anchor = column.findIndex(item => item.key === (before ?? after))
  const offset = anchor < 0 ? column.length : anchor + (before ? 0 : 1)
  column.splice(offset, 0, { key, lane, origin: phase(byKey.get(key)) })
  // 布局偏好有独立的存储预算，不能因项目超过 600 条就丢失刚移动的卡片。
  // 优先保留跨列位置，再保留目标列中的顺序。未记录的卡片仍按来源排序显示。
  const all = [...retained, ...column]
  const keep = new Set([key])
  for (const item of [...all].reverse()) {
    if (keep.size < 600 && item.lane !== item.origin) keep.add(item.key)
  }
  for (const item of all) {
    if (keep.size >= 600) break
    keep.add(item.key)
  }
  return all.filter(item => keep.has(item.key)).map(({ key, lane, origin }) => ({ key, lane, origin }))
}

/** 同一列中未手工排过序的任务沿用总览排序，插入后保留相邻位置。 */
function ordered(items, positions) {
  return items.slice().sort((a, b) => (positions.get(a.key)?.order ?? Infinity) - (positions.get(b.key)?.order ?? Infinity))
}

/**
 * 数据和筛选使用全量列表，DOM 随滚动分批追加。重新渲染时先恢复原可见范围，
 * 避免合并状态更新把用户从靠后的卡片拉回顶部。到达末尾后移除监听。
 */
export function appendCards(container, items, create, previous = 0) {
  let index = 0
  function append(count) {
    const end = Math.min(items.length, index + count)
    const fragment = document.createDocumentFragment()
    while (index < end) fragment.append(create(items[index++]))
    container.append(fragment)
    if (index === items.length) container.onscroll = null
  }
  container.onscroll = () => {
    if (container.scrollHeight - container.scrollTop - container.clientHeight < 700) append(60)
  }
  append(Math.max(60, previous))
}

/** 拖动只更新插件本地布局。普通点击打开任务详情，移动手势不会触发派发或远端状态变更。 */
export function createBoard({ phase, phases, card, rows, render }) {
  const board = byId('board')
  const reset = byId('reset-board')
  const notice = byId('board-note')
  let positions = new Map()
  let drag
  let blockedClick = false
  let saving = false
  let generation = 0
  let redraw = false
  let scrollFrame

  // TAPD 默认按项目真实状态分列。保留旧的本地拖动记录，切换展示方式不能删除布局或写回来源。
  const layout = byId('tapd-layout')
  const help = byId('board-help')
  const originalHelp = help.textContent
  let localTapd = false
  let layoutWrites = Promise.resolve()
  const laneOf = row => row.source === 'tapd' && !localTapd ? phase(row) : positions.get(row.key)?.lane ?? phase(row)

  /** 显式切换和跨列拖动共用本机偏好，快速切换时按点击顺序保存。 */
  function selectLayout(enabled) {
    localTapd = enabled
    layoutWrites = layoutWrites.then(() => orca.storage.set(tapdLayoutKey, enabled)).catch(() => {
      notice.textContent = '未能保存分列偏好，本次选择仍然有效。'
    })
  }
  layout.onclick = () => {
    selectLayout(!localTapd)
    notice.textContent = ''
    render()
  }

  /** 同步其他编辑器保存的位置，防止慢读取把本窗口更新后的顺序还原。 */
  async function load() {
    const revision = ++generation
    try {
      const [entries, enabled] = await Promise.all([storageKey, tapdLayoutKey].map(key => orca.storage.get(key)))
      if (revision !== generation) return
      localTapd = enabled === true
      positions = boardPositions(entries, rows(), phase)
      render()
    } catch {
      announce('看板位置读取失败，请稍后重试。', 'error')
    }
  }
  orca.storage.onDidChange?.(({ key }) => {
    if ((key === storageKey || key === tapdLayoutKey) && !saving) void load()
  })

  /** 写入时重新合并最新布局。无权限或磁盘失败时恢复原顺序，只有保存成功才提示已移动。 */
  async function save(move) {
    if (saving) return
    saving = true
    generation++
    reset.disabled = true
    try {
      const all = rows()
      const latest = boardPositions(await orca.storage.get(storageKey), all, phase)
      let entries
      if (move) {
        const { key, lane, before, after, origin } = move
        const row = all.find(item => item.key === key)
        if (!row || phase(row) !== origin) {
          notice.textContent = '任务状态已更新，请重新拖动。'
          return
        }
        entries = moveCard(latest, all, phase, key, lane, before, after)
      } else {
        // 仅恢复本次加载的任务，未连接或其他账号下的排序不受影响。
        const keys = new Set(all.map(item => item.key))
        entries = [...latest.values()].filter(item => !keys.has(item.key))
      }
      await orca.storage.set(storageKey, entries)
      positions = boardPositions(entries, rows(), phase)
      // 只有用户主动将 TAPD 卡片移到别列才切回本地分列，其他来源的布局操作保持独立。
      if (move && move.lane !== move.origin && all.some(row => row.key === move.key && row.source === 'tapd')) {
        selectLayout(true)
      } else if (!move && localTapd) selectLayout(false)
      notice.textContent = move ? '已保存至「' + phases[move.lane] + '」· 仅本机' : '已恢复来源分组及默认排序'
    } catch {
      notice.textContent = '位置保存失败，已保留原布局。'
    } finally {
      saving = false
      render()
      // 键盘移动后把焦点还给同一张卡，鼠标拖动不强行滚动整个页面。
      if (move?.keyboard && !board.hidden) {
        const moved = [...board.querySelectorAll('.tile')].find(tile => tile.dataset.key === move.key)
        moved?.focus()
      }
    }
  }
  reset.onclick = () => void save(null)

  /** 在新列按卡片中线计算落点，首位、末位和空列都允许放置。 */
  function locate() {
    const { x, y, tile } = drag
    const zone = board.getBoundingClientRect()
    if (x < zone.left || x > zone.right || y < zone.top || y > zone.bottom) return null
    for (const column of board.children) {
      const rect = column.getBoundingClientRect()
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue
      const neighbors = [...column.querySelectorAll('.tile')].filter(item => item !== tile)
      const before = neighbors.find(item => {
        const box = item.getBoundingClientRect()
        return y < box.top + box.height / 2
      })
      return { column, before, after: before ? null : neighbors.at(-1) }
    }
    return null
  }

  /** 只给当前落点画插入线，不移动真实节点，避免计算中线时因布局变化来回跳动。 */
  function highlight(target) {
    board.querySelector('.drop-lane')?.classList.remove('drop-lane')
    board.querySelector('.insert-before')?.classList.remove('insert-before')
    board.querySelector('.insert-after')?.classList.remove('insert-after')
    target?.column.classList.add('drop-lane')
    target?.before?.classList.add('insert-before')
    target?.after?.classList.add('insert-after')
  }

  /** 接近边缘时连续滚动看板或所在长列，窄窗口也能拖到屏幕外的列。 */
  function scroll() {
    if (!drag?.ghost) return
    const { x, y } = drag
    const rect = board.getBoundingClientRect()
    const speed = (value, start, end) => value < start + 32 ? -10 : value > end - 32 ? 10 : 0
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      board.scrollLeft += speed(x, rect.left, rect.right)
      const target = locate()
      if (target) {
        const bounds = target.column.getBoundingClientRect()
        target.column.scrollTop += speed(y, Math.max(bounds.top, 0), Math.min(bounds.bottom, window.innerHeight))
      }
      highlight(target)
    } else highlight(null)
    scrollFrame = window.requestAnimationFrame(scroll)
  }

  /** 先保留鼠标点击语义，超过移动阈值才显示拖影。指针捕获保证移出原卡片也能结束。 */
  board.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return
    blockedClick = false
    const tile = event.target.closest('.tile')
    if (!tile || saving) return
    const box = tile.getBoundingClientRect()
    drag = { tile, id: event.pointerId, x: event.clientX, y: event.clientY, box,
      dx: event.clientX - box.left, dy: event.clientY - box.top }
    tile.setPointerCapture?.(event.pointerId)
  })
  board.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return
    if (!drag.ghost) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return
      blockedClick = true
      drag.ghost = drag.tile.cloneNode(true)
      drag.ghost.setAttribute('aria-hidden', 'true')
      drag.ghost.tabIndex = -1
      drag.ghost.classList.add('drag-ghost')
      drag.ghost.style.width = drag.box.width + 'px'
      byId('center').append(drag.ghost)
      drag.tile.classList.add('drag-source')
      scrollFrame = window.requestAnimationFrame(scroll)
    }
    drag.x = event.clientX
    drag.y = event.clientY
    drag.ghost.style.transform = 'translate(' + (drag.x - drag.dx) + 'px,' + (drag.y - drag.dy) + 'px)'
    highlight(locate())
  })

  /** 只在有效列松开时保存。取消、失焦和移出窗口均清除拖影，保留原任务状态。 */
  function finish(event) {
    if (!drag || (event?.pointerId != null && event.pointerId !== drag.id)) return
    const { tile, ghost } = drag
    let target
    if (ghost && event?.type === 'pointerup') {
      drag.x = event.clientX
      drag.y = event.clientY
      target = locate()
    }
    drag = null
    if (ghost) {
      window.cancelAnimationFrame(scrollFrame)
      ghost.remove()
      tile.classList.remove('drag-source')
      highlight(null)
    }
    if (target) {
      void save({ key: tile.dataset.key, origin: Number(tile.dataset.origin), lane: Number(target.column.dataset.lane),
        before: target.before?.dataset.key, after: target.after?.dataset.key })
    } else if (redraw) render()
  }
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) board.addEventListener(event, finish)
  window.addEventListener('blur', () => finish())
  window.addEventListener('keydown', event => { if (event.key === 'Escape') finish() })
  // 部分宿主在拖动完成后仍会合成 click；键盘触发的点击必须继续可用。
  board.addEventListener('click', event => {
    if (blockedClick && event.detail) {
      event.stopPropagation()
      event.preventDefault()
    }
  }, true)

  /** 键盘与指针共用保存路径。纵向移动一格，横向移动到相邻列末尾。 */
  board.addEventListener('keydown', event => {
    const tile = event.target.closest('.tile')
    if (!tile || !event.altKey || !directions.includes(event.key) || saving || drag) return
    event.preventDefault()
    const column = tile.closest('.lane')
    const change = { key: tile.dataset.key, lane: Number(column.dataset.lane), origin: Number(tile.dataset.origin), keyboard: true }
    const tiles = [...column.querySelectorAll('.tile')]
    const index = tiles.indexOf(tile)
    if (event.key === 'ArrowUp' && index > 0) change.before = tiles[index - 1].dataset.key
    else if (event.key === 'ArrowDown' && index < tiles.length - 1) change.after = tiles[index + 1].dataset.key
    else if (event.key === 'ArrowLeft' && change.lane > 0) change.lane--
    else if (event.key === 'ArrowRight' && change.lane < phases.length - 1) change.lane++
    else return
    void save(change)
  })

  /** 后台同步可能在拖动途中到达。推迟替换指针捕获节点，并恢复各列原有的滚动位置。 */
  function draw(groups, filter) {
    const all = rows()
    layout.hidden = (filter && filter !== 'tapd') || !all.some(row => row.source === 'tapd')
    layout.disabled = saving
    layout.setAttribute('aria-pressed', String(localTapd))
    layout.textContent = localTapd ? '切回 TAPD 状态' : '查看本地分列'
    help.textContent = layout.hidden ? originalHelp : localTapd
      ? 'TAPD 当前按本地布局分列，拖动不会修改网页状态。'
      : 'TAPD 按网页状态分列。拖动换列会切到本地布局。'
    redraw = Boolean(drag)
    if (redraw) return
    const offsets = [...board.children].map(column => column.scrollTop)
    const lengths = [...board.children].map(column => column.scrollTop ? column.childElementCount - 1 : 0)
    const left = board.scrollLeft
    reset.disabled = saving || !all.some(row => positions.has(row.key))
    board.replaceChildren(...groups.map((items, index) => {
      const column = node('section', '', 'lane p' + index)
      column.dataset.lane = String(index)
      const heading = node('h2')
      heading.append(node('i'), phases[index], node('small', String(items.length)))
      column.append(heading)
      appendCards(column, ordered(items, positions), row => {
        const tile = card(row, 'tile')
        tile.dataset.key = row.key
        tile.dataset.origin = String(phase(row))
        tile.setAttribute('aria-describedby', 'board-help')
        const grip = node('span', '', 'grip')
        grip.setAttribute('aria-hidden', 'true')
        tile.querySelector('.meta').append(grip)
        if (index !== phase(row)) tile.querySelector('.sub').append(node('span', '本地移动', 'activity'))
        return tile
      }, lengths[index])
      if (!items.length) column.append(node('p', '拖到这里', 'empty'))
      return column
    }))
    board.scrollLeft = left
    for (const column of board.children) column.scrollTop = offsets[column.dataset.lane] ?? 0
  }

  // 同一任务的来源进展优先于之前的手动分组，不更新总览计数或来源状态。
  function reconcile() {
    positions = boardPositions([...positions.values()], rows(), phase)
  }
  return { load, draw, laneOf, reconcile }
}
