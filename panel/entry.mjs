// 共用一份静态脚本和拼音词典。只有 Swift 浮窗注册了专用桥，Orca 侧栏和编辑器仍用宿主桥。
// 两个入口的事件处理器只能在各自的文档上初始化，构建时会把两个模块和依赖全部打进本地文件。
if (window.webkit?.messageHandlers?.taskBoard && document.getElementById('center')) {
  void import('./dashboard-window.mjs')
} else {
  void import('./panel.mjs')
}
