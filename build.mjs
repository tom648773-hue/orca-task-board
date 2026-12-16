import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const source = import.meta.dirname
const output = process.argv[2] ? resolve(process.argv[2]) : source

await mkdir(output, { recursive: true })
await build({
  absWorkingDir: source,
  entryPoints: ['worker/main.ts'],
  outfile: resolve(output, 'worker.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  legalComments: 'eof'
})

if (output !== source) {
  const packageFiles = ['orca-plugin.json', 'task-board.swift', 'panel', 'LICENSE', 'THIRD_PARTY_NOTICES.md']
  await Promise.all(
    packageFiles.map((file) =>
      cp(resolve(source, file), resolve(output, file), { recursive: true })
    )
  )
}

// 只打包负责人搜索用的匹配器和字典。复制面板后再生成，避免旧产物覆盖本次构建。
// 和 worker 一样将产物随插件分发，面板不依赖 node_modules，也无需向外部服务发送成员信息。
await build({
  stdin: { contents: "export { match } from 'pinyin-pro'", resolveDir: source },
  outfile: resolve(output, 'panel/member-pinyin.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  charset: 'utf8',
  minify: true,
  banner: { js: '// 由 build.mjs 生成，拼音匹配器的许可见 THIRD_PARTY_NOTICES.md。' }
})

// 原生浮窗只加载一份随插件发布的静态文档。打包所有脚本、样式和拼音字典，无需文件访问权限或本地服务器。
const windowCode = await build({
  absWorkingDir: source, entryPoints: ['panel/dashboard-window.mjs'], bundle: true, write: false,
  platform: 'browser', format: 'iife', target: 'safari17', charset: 'utf8', legalComments: 'none'
})
const panelFile = name => readFile(resolve(source, 'panel', name), 'utf8')
const styles = (await Promise.all(['styles.css', 'dashboard.css'].map(panelFile))).join('\n')
const html = (await panelFile('dashboard.html')).replace(/^[ \t]*<link rel="stylesheet"[^>]*>\n/gm, '')
  .replace('</head>', () => '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-taskboard\'; style-src \'unsafe-inline\'; img-src data: blob:; media-src blob:; base-uri \'none\'; form-action \'none\'"><style>' + styles + '</style></head>')
  .replace('<script type="module" src="dashboard.mjs"></script>',
    () => '<script nonce="taskboard">' + windowCode.outputFiles[0].text.replaceAll(/<\/script/gi, '<\\/script') + '</script>')
await writeFile(resolve(output, 'task-board.html'), html)
console.log('task board 构建完成')
