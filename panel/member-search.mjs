import { match } from './member-pinyin.mjs'

/** 统一全角输入、大小写、拼音声调和空白。保留账号中的标点，ü 和 v 均按键盘拼音处理。 */
function searchText(value) {
  return value.normalize('NFKC').toLowerCase().normalize('NFD')
    .replaceAll('u\u0308', 'v').replace(/[\u0300\u0301\u0304\u030c\s]/gu, '')
}

/** 同一字段按原文、连续拼音、跳字匹配依次排序。每个音节可只输开头，支持多音字和中拼混输。 */
function memberRank(value, query) {
  if (!value) return Infinity
  const text = searchText(value)
  if (text === query) return 0
  if (text.startsWith(query)) return 1
  if (text.includes(query)) return 2
  // 单个音节最长六个字母。粘贴很长的内容时，先排除不可能匹配的短字段。
  if (query.length > text.length * 6) return Infinity
  const positions = match(text, query, { precision: 'start', continuous: false, v: true })
  if (!positions?.length) return Infinity
  if (positions.at(-1) - positions[0] + 1 !== positions.length) return 5
  return positions[0] === 0 ? 3 : 4
}

/** 姓名和账号单独匹配，避免把两者拼接产生误命中。同分保留项目原始顺序，不改变提交用的账号。 */
export function searchMembers(members, keyword) {
  const query = searchText(keyword)
  if (!query) return members
  const groups = Array.from({ length: 6 }, () => [])
  for (const member of members) {
    const { name, nick } = member
    let rank = memberRank(name, query)
    if (rank !== 0 && name !== nick) rank = Math.min(rank, memberRank(nick, query))
    if (Number.isFinite(rank)) groups[rank].push(member)
  }
  return groups.flat()
}
