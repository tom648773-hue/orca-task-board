import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build, transform } from 'esbuild'

const source = import.meta.dirname
const output = process.argv[2] === 'dist' ? join(source, 'dist') : source
const runtime = [
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'cover.webp', 'orca-plugin.json', 'task-board.swift',
  'panel/index.html', 'panel/styles.css'
]
const generated = ['worker.mjs', 'panel/task-board.mjs', 'task-board.html']

// 发行目录只允许列出的静态资源和生成物。遇到旧文件时停止，避免误发测试数据或删除本机文件。
if (output !== source) {
  await mkdir(join(output, 'panel'), { recursive: true })
  const allowed = new Set([...runtime, ...generated, 'panel'])
  for (const name of await readdir(output, { recursive: true })) {
    if (!allowed.has(name.replaceAll('\\', '/'))) throw new Error('发行目录含额外文件，请换用干净目录')
  }
  await Promise.all(runtime.map(name => copyFile(join(source, name), join(output, name))))
}

// 保留可读的变量名和换行。源码直接从 Zod 命名空间引用成员，避免随包带入未使用的语言表。
const common = { absWorkingDir: source, bundle: true, charset: 'utf8', legalComments: 'eof',
  supported: { 'template-literal': false } }

// 两个入口都保留标识符和换行，仅用制表符缩进。先展开模板，再复核转换结果，避免改写多行文本。
async function bundle(options) {
  const { outputFiles: [file] } = await build({ ...common, ...options, write: false })
  const compact = file.text.replace(/^(?:  )+/gm, indent => '\t'.repeat(indent.length / 2))
  if ((await transform(file.text)).code !== (await transform(compact)).code) throw new Error('缩进转换改变了脚本内容')
  await writeFile(file.path, compact)
}
await bundle({
  entryPoints: ['worker/main.ts'], outfile: join(output, 'worker.mjs'),
  platform: 'node', format: 'esm', target: 'node22', minifySyntax: true
})

// 词典按读音分组，每组仅经 for...of 枚举。单字数组改成字符串后仍按 Unicode 码点逐个迭代。
// 只转换固定依赖中的单字表，不改变读音、排列和多音字。若上游换了数据结构，应先重新核对。
const dictionary = {
  name: 'member-pinyin',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]pinyin-pro[\\/]dist[\\/]esm[\\/]data[\\/]dict1\.mjs$/ }, async ({ path }) => {
      const text = await readFile(path, 'utf8')
      if (!text.includes('for (let char of chars)')) throw new Error('需要核对拼音字典格式')
      const contents = text.replace(/\[(?:\s*'\p{Script=Han}'\s*,?)+\s*\]/gu, group => {
        const chars = group.match(/\p{Script=Han}/gu).join('')
        return JSON.stringify(chars)
      })
      return { contents, loader: 'js' }
    })
  }
}

// 两种容器共享桌面端脚本。关闭分块，保证启动时不会向外部请求代码。
await bundle({
  entryPoints: ['panel/entry.mjs'], outfile: join(output, 'panel/task-board.mjs'),
  platform: 'browser', format: 'iife', target: 'safari17', plugins: [dictionary]
})

// Swift 只读固定的本地脚本与样式，装载前填入占位符和随机 nonce。页面本身没有文件访问权限。
const panelFile = name => readFile(join(source, 'panel', name), 'utf8')
const html = (await panelFile('dashboard.html')).replace(/^[ \t]*<link rel="stylesheet"[^>]*>\n/gm, '')
  .replace('</head>', () => '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-taskboard\'; style-src \'unsafe-inline\'; img-src data: blob:; media-src blob:; base-uri \'none\'; form-action \'none\'"><style>/* 内嵌任务样式 */</style></head>')
  .replace('<script type="module" src="dashboard.mjs"></script>',
    '<script nonce="taskboard">/* 内嵌任务脚本 */</script>')
const dashboardStyles = await panelFile('dashboard.css')
await writeFile(join(output, 'task-board.html'), html.replace('</style>', () => '\n' + dashboardStyles + '</style>'))
console.log('task board 构建完成')
