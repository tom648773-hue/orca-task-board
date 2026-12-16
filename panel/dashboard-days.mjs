/* global orca */
import { button, byId, node, request } from './view.mjs'

// 北京时间自然日使用同一时区边界；日历运算全部用 UTC，避免本机夏令时使月份错位。
const calendarDay = stamp => new Date(stamp).toISOString().slice(0, 10)
const localDay = value => calendarDay(Date.parse(value) + 8 * 3_600_000)
const today = () => localDay(new Date().toISOString())
const preference = 'task-board:day'
const monthOf = date => date.slice(0, 7)
const monthDate = month => new Date(month + '-01T00:00:00Z')

/** 固定的今日卡片和按日弹窗共用内存查询。切换日期只修改弹窗，不切换来源或任务视图。 */
export function createDailyStats({ sources, icon }) {
  const dialog = byId('days-dialog')
  const open = byId('open-days')
  let current = today()
  let selected = current
  let month = monthOf(current)
  let scope
  let revision
  let dirty = false
  const cache = new Map()
  let save = Promise.resolve()

  // 只恢复当天手工选择过的日期。隔日打开自动回到今天，晚到的偏好读取不覆盖用户操作。
  void orca.storage.get(preference).then(value => {
    if (dirty || value?.today !== current || !/^\d{4}-\d\d-\d\d$/.test(value.day) || value.day > current) return
    if (calendarDay(Date.parse(value.day)) === value.day) selected = value.day
  }).catch(() => {})

  /** 每个来源按日期复用请求，迟到回执只更新自己的缓存槽。所有统计都在首屏任务之外异步加载。 */
  function report(source, day) {
    if (scope.pending) return undefined
    const key = source + day
    if (!cache.has(key)) {
      const entry = {}
      cache.set(key, entry)
      // 只缓存最近查询的统计数字。过期请求不能复用到其他项目，也不能触发重新查询。
      if (cache.size > 24) cache.delete(cache.keys().next().value)
      void request('center-daily', { day, source, revision }).catch(() => null).then(value => {
        if (entry !== cache.get(key)) return
        entry.data = ['added', 'changed', 'mine', 'others', 'unknown'].every(field =>
          Number.isSafeInteger(value?.[field]) && value[field] >= 0) ? value : null
        if (day === current || (dialog.open && day === selected)) draw()
      })
    }
    return cache.get(key).data
  }

  /** 数据不足时显示缺口。来源无法识别当前账号时不应把所有解决项分给其他人。 */
  function counts(day) {
    const data = report(scope.source, day)
    const notes = []
    if (data === null) notes.push('统计暂不可用')
    if (data?.incomplete) notes.push('仅含可读取的数据')
    if (data?.latestOnly) notes.push('部分修改按最后更新时间统计')
    if (data?.historyMissing) notes.push('解决记录可能不完整')
    if (data?.anonymous) notes.push('无法识别当前账号')
    const total = data ? data.mine + data.others + data.unknown : 0
    return { ...data, notes, pending: data === undefined,
      solved: !data || (data.historyMissing && !total) ? '—' : total }
  }

  /** 顶部固定今天，日历单独切换日期。只替换数字，不重建按钮或滚动列表。 */
  function draw() {
    if (!scope) return
    const now = counts(current)
    for (const field of ['added', 'changed', 'solved']) byId('today-' + field).textContent = String(now[field] ?? '—')
    const note = byId('today-note')
    note.textContent = now.pending ? '统计中' : now.notes.length ? '部分数据' : ''
    note.hidden = !note.textContent
    open.title = ['按日统计项目全员', ...now.notes].join(' · ')
    if (!dialog.open) return
    const stats = selected === current ? now : counts(selected)
    byId('days-title').textContent = sources[scope.source] + ' · 按日统计'
    byId('report-day').textContent = selected.replace('-', ' 年 ').replace('-', ' 月 ') + ' 日'
    for (const field of ['added', 'changed', 'solved', 'mine', 'others', 'unknown']) {
      const missing = ['mine', 'others'].includes(field) && (stats.anonymous || stats.solved === '—')
      byId('day-' + field).textContent = missing ? '—' : String(stats[field] ?? '—')
    }
    byId('day-unknown').parentElement.hidden = !stats.unknown
    byId('day-note').textContent = stats.pending ? '正在统计…' : stats.notes.join('。')
  }

  /** 日期只记入本机偏好，翻页浏览月份不产生网络请求。 */
  function choose(day) {
    if (day > current) return
    selected = day
    month = monthOf(day)
    const value = { today: current, day }
    save = save.then(() => orca.storage.set(preference, value)).catch(() => {})
    calendar()
    draw()
    byId('month-days').querySelector('[aria-pressed=true]')?.focus({ preventScroll: true })
  }

  /** 每周从周一开始，禁选未来日期，跨月和闰年的天数交给日历计算。 */
  function calendar() {
    const first = monthDate(month)
    const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
    byId('month-label').textContent = month.replace('-', ' 年 ') + ' 月'
    byId('next-month').disabled = month >= monthOf(current)
    byId('previous-month').disabled = month <= '1970-01'
    const cells = Array.from({ length: (first.getUTCDay() + 6) % 7 }, () => node('span'))
    for (let n = 1; n <= count; n++) {
      const day = month + '-' + String(n).padStart(2, '0')
      const cell = button(String(n), () => choose(day), 'quiet')
      cell.disabled = day > current
      cell.setAttribute('aria-label', day)
      cell.setAttribute('aria-pressed', String(selected === day))
      if (day === current) cell.setAttribute('aria-current', 'date')
      cells.push(cell)
    }
    byId('month-days').replaceChildren(...cells)
  }

  for (const [id, delta] of [['previous-month', -1], ['next-month', 1]]) {
    byId(id).onclick = () => {
      const first = monthDate(month)
      month = monthOf(calendarDay(first.setUTCMonth(first.getUTCMonth() + delta)))
      calendar()
    }
  }
  byId('current-day').onclick = () => choose(current)
  byId('close-days').onclick = () => dialog.close()
  open.prepend(icon('calendar'))
  open.onclick = () => {
    dirty = true
    month = monthOf(selected)
    dialog.showModal()
    calendar()
    draw()
  }
  // 常驻浮窗不会在午夜重新初始化。再次显示或定时刷新时切换统计日并清空昨日缓存。
  function rollover() {
    const next = today()
    if (next === current) return
    current = selected = next
    month = monthOf(current)
    cache.clear()
    if (dialog.open) calendar()
    draw()
  }
  return {
    rollover,
    clear() {
      scope = undefined
      byId('source-day').hidden = true
      cache.clear()
      if (dialog.open) dialog.close()
    },
    update(snapshot, filter) {
      const item = snapshot.sources.find(row => row.source === filter)
      const available = ['tapd', 'github', 'jira'].includes(filter) && item?.projectId &&
        !['disconnected', 'choose'].includes(item.state)
      byId('source-day').hidden = !available
      if (scope?.source !== filter && dialog.open) dialog.close()
      if (revision !== snapshot.revision) {
        revision = snapshot.revision
        cache.clear()
      }
      // 聚合页和本机来源不请求统计。旧项目响应即使晚到也不会出现在新来源。
      if (!available) { scope = undefined; return }
      scope = { source: filter, pending: !!snapshot.pending }
      rollover()
      draw()
    }
  }
}
