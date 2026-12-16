import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import dictionary from 'pinyin-pro/dist/esm/data/dict1.mjs'
import { test } from 'node:test'
import { searchMembers } from '../panel/member-search.mjs'

// 所有成员均为虚构示例。使用相同版本的匹配器覆盖搜索排序逻辑，发行词典另行逐字核对。
const members = [
  { name: '成员甲', nick: 'member-a' },
  { name: '成员乙', nick: 'member-b' },
  { name: '', nick: 'CYJ' },
  { name: '单元测试', nick: 'unit-test' },
  { name: '绿色示例', nick: 'fixture' }
]
const accounts = query => searchMembers(members, query).map(row => row.nick)

test('负责人支持全拼、缩写、中文跳字、部分拼音、混输以及账号模糊匹配', () => {
  for (const query of ['chengyuanjia', 'chéng yuán jiǎ', '成甲', '成yj', 'chyj', 'chengj', 'MBRA']) {
    assert.deepEqual(accounts(query), ['member-a'], query)
  }
  assert.deepEqual(accounts('cyy'), ['member-b'])
  assert.deepEqual(accounts('成员甲m'), [])
  assert.deepEqual(accounts('不存在的成员'), [])
})

test('多音字和带声调的 ü 均可查找，中文账号没有显示名时也可按拼音查找', () => {
  for (const query of ['shanyuan', 'danyuan']) assert.deepEqual(accounts(query), ['unit-test'])
  for (const query of ['lvse', 'lüse', 'lǜ sè']) assert.deepEqual(accounts(query), ['fixture'])
  const accountOnly = [{ nick: '示例账号', name: '' }]
  assert.deepEqual(searchMembers(accountOnly, 'slzh'), accountOnly)
})

test('原文命中优先，空输入和同分结果保持成员列表顺序', () => {
  assert.deepEqual(accounts('ＣＹＪ'), ['CYJ', 'member-a'])
  assert.deepEqual(accounts('成员'), ['member-a', 'member-b'])
  assert.deepEqual(accounts('   '), members.map(row => row.nick))
  // 连续匹配优先于跳字命中，返回对象保留原账号，不能将匹配文本用于写入。
  const rows = [{ name: '测试甲', nick: 'first' }, { name: '测甲', nick: 'second' }]
  assert.deepEqual(searchMembers(rows, 'cj'), [rows[1], rows[0]])
})

// 对照锁定版本的原始词典核实实际打包结果。只解析字面量，不执行构建产物中的任意代码。
test('发行脚本保留完整单字读音及多音字顺序', async () => {
  const script = await readFile(new URL('../panel/task-board.mjs', import.meta.url), 'utf8')
  const table = script.match(/\bmap = \{\n([^}]+)\n\s*\};\n\s*DICT1 = new FastDictFactory\(\)/u)
  assert.ok(table, '打包器输出格式变化时需要复核字典')
  const entries = new Map()
  for (const row of table[1].split('\n')) {
    const match = row.match(/^\s*"?([^":]+)"?: "(\p{Script=Han}+)",?$/u)
    assert.ok(match, '词典组必须由读音和单字串组成')
    // 按码点遍历，保留辅助平面字符，同时与依赖的同字覆盖顺序一致。
    for (const character of match[2]) entries.set(character, match[1])
  }
  assert.equal(entries.size, dictionary.NumberDICT.filter(Boolean).length + dictionary.StringDICT.size)
  for (const [character, pronunciation] of entries) assert.equal(pronunciation, dictionary.get(character))
})
