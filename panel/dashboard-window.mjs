// 独立窗口与受信任 worker 只通过进程私有管道通信。网页无法自行打开文件或连接网络。
const bridge = window.webkit.messageHandlers.taskBoard
// 与 Orca JSON 桥保持一致，先移除可选字段中的 undefined，避免 WebKit 整份拒绝。
const send = (name, input = null) => bridge.postMessage(JSON.parse(JSON.stringify({ name, input })))
window.orca = {
  plugin: { request: send },
  storage: {
    get: key => send('preference-read', { key }),
    set: (key, value) => send('preference-write', { key, value })
  },
  shell: { openExternal: url => send('external-link', url) },
  dismiss: () => send('dismiss')
}

// 关闭快捷键只关闭最上层，沿用各弹窗的保存锁和媒体清理逻辑。
window.dismissTaskBoard = () => {
  for (const [dialog, close] of [['media-viewer', 'media-close'], ['launch-dialog', 'close-launch'],
    ['custom-dialog', 'close-custom'], ['task-dialog', 'close-detail'], ['days-dialog', 'close-days']]) {
    if (document.getElementById(dialog).open) { document.getElementById(close).click(); return }
  }
  document.getElementById('close-center').click()
}
document.documentElement.classList.add('native-center')
// 动态导入确保 task board 模块初始化时已经能访问上面的桥，所有依赖会在构建期内联。
void import('./dashboard.mjs').then(() => send('ready')).catch(() => send('load-error'))
