import assert from 'node:assert/strict'
import { test } from 'node:test'
import { searchMembers } from '../panel/member-search.mjs'

// 所有成员均为虚构示例。使用插件实际分发的匹配器，覆盖打包后的字典和搜索排序逻辑。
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
