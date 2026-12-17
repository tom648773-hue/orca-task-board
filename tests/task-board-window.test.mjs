import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

// 单独编译窗口类，禁用应用激活，不加载看板、真实偏好、网络或父进程管道。
test('原生窗口具有系统按钮、正常层级和跨屏恢复能力', { skip: process.platform !== 'darwin' }, () => {
  const source = readFileSync('task-board.swift', 'utf8')
  const declarations = source.slice(0, source.indexOf('final class MediaWindow'))
    .replace('UserDefaults(suiteName: "local.task-board.window")', 'Optional<UserDefaults>.none')
  const input = declarations + `
    let app = NSApplication.shared
    _ = app.setActivationPolicy(.prohibited)
    guard app.activationPolicy() == .prohibited else { exit(3) }
    let window = CenterWindow()
    print(!window.isVisible && !window.isKeyWindow && !app.isActive)
    print(window.styleMask.isSuperset(of: [.titled, .closable, .resizable, .miniaturizable]))
    for kind: NSWindow.ButtonType in [.closeButton, .miniaturizeButton, .zoomButton] {
        print(window.standardWindowButton(kind)?.isEnabled == true)
    }
    print(window.level == .normal && window.isMovable && !window.hidesOnDeactivate)
    print(!window.isReleasedWhenClosed)
    let primary = NSRect(x: 0, y: 24, width: 1440, height: 840)
    let secondary = NSRect(x: -1920, y: 0, width: 1920, height: 1080)
    let saved = NSRect(x: -1500, y: 70, width: 1300, height: 980)
    print(visibleCenterFrame(saved, screens: [primary, secondary], fallback: primary) == saved)
    let moved = visibleCenterFrame(saved, screens: [primary], fallback: primary)
    print(primary.contains(moved) && moved.width == saved.width && moved.height == primary.height)
    print(primary.contains(visibleCenterFrame(nil, screens: [primary], fallback: primary)))
    print(!window.isVisible && !app.isActive)
  `
  const result = spawnSync('/usr/bin/swift', ['-'], { input, encoding: 'utf8', timeout: 60000 })
  assert.equal(result.status, 0, result.stderr.slice(0, 450))
  assert.deepEqual(result.stdout.trim().split('\n'), Array(11).fill('true'))
  // 手动打开和关闭路径仅做源码约束，绝不执行激活、显示、最小化等真实桌面操作。
  assert.match(source, /if window\.isMiniaturized \{ window\.deminiaturize\(nil\) \}/)
  assert.match(source, /func windowDidMove[^\n]+rememberFrame/)
  assert.match(source, /func windowDidResize[^\n]+rememberFrame/)
  assert.doesNotMatch(source, /CGWindowListCopyWindowInfo|\.borderless|\.floating/)
})
