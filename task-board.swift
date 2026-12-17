import AppKit
import WebKit

// 只保存窗口外框，不记录桌面内容、工作区或任务信息。拔掉显示器后优先移回当前可见区域。
func visibleCenterFrame(_ saved: NSRect?, screens: [NSRect], fallback: NSRect) -> NSRect {
    let initial = NSSize(width: min(1320, fallback.width * 0.9), height: min(900, fallback.height * 0.9))
    let centered = NSRect(x: fallback.midX - initial.width / 2, y: fallback.midY - initial.height / 2,
                          width: initial.width, height: initial.height)
    guard let frame = saved, !frame.isEmpty, !frame.isInfinite,
          [frame.minX, frame.minY, frame.width, frame.height].allSatisfy({ $0.isFinite }) else { return centered }
    // 跨屏窗口选取相交面积最大的屏幕；完全离屏则在当前屏幕居中，保留可容纳的尺寸。
    func overlap(_ area: NSRect) -> CGFloat {
        let rect = area.intersection(frame)
        return rect.isNull ? 0 : rect.width * rect.height
    }
    let best = screens.filter { overlap($0) > 0 }.max { overlap($0) < overlap($1) }
    let area = best ?? fallback
    let width = min(max(640, frame.width), area.width)
    let height = min(max(420, frame.height), area.height)
    let x = best == nil ? area.midX - width / 2 : frame.minX
    let y = best == nil ? area.midY - height / 2 : frame.minY
    return NSRect(x: max(area.minX, min(x, area.maxX - width)),
                  y: max(area.minY, min(y, area.maxY - height)), width: width, height: height)
}

// 使用正常层级的系统窗口。由显式打开命令恢复最小化，失焦时保持内容可见。
final class CenterWindow: NSWindow {
    private let preferences = UserDefaults(suiteName: "local.task-board.window")
    private let frameKey = "taskBoardFrame"

    // 延迟展示，加载和布局不改变前台应用。系统按钮与原生拖动区域交给 AppKit 管理。
    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
                   styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: true)
        title = "task board"
        level = .normal
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        collectionBehavior = [.fullScreenPrimary]
        restoreFrame(preferences?.string(forKey: frameKey).map(NSRectFromString))
        NotificationCenter.default.addObserver(self, selector: #selector(screenLayoutChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
    }

    // 系统全屏时 AppKit 决定位置，避免使用全屏矩形覆盖普通窗口的偏好。
    @objc func screenLayoutChanged() {
        if !styleMask.contains(.fullScreen) && !isMiniaturized { restoreFrame(frame) }
    }

    // 屏幕坐标使用点，包含标题栏。显示器休眠时暂不修改原有尺寸。
    private func restoreFrame(_ previous: NSRect?) {
        guard let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        minSize = NSSize(width: min(640, area.width), height: min(420, area.height))
        let target = visibleCenterFrame(previous, screens: NSScreen.screens.map(\.visibleFrame), fallback: area)
        if target != frame { setFrame(target, display: false) }
    }

    // 仅持久化已展示的普通窗口，避免媒体预览、最小化和全屏污染下一次打开的位置。
    func rememberFrame() {
        guard isVisible, !isMiniaturized, !styleMask.contains(.fullScreen) else { return }
        preferences?.set(NSStringFromRect(frame), forKey: frameKey)
    }

    // 辅助窗口没有系统菜单栏，通过响应链保留输入框的复制、粘贴与撤销，关闭快捷键也只作用于最上层。
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, let key = event.charactersIgnoringModifiers?.lowercased() {
            if key == "w" {
                (contentView as? WKWebView)?.evaluateJavaScript("window.dismissTaskBoard?.()")
                return true
            }
            if key == "m" { performMiniaturize(nil); return true }
            let actions = ["a": "selectAll:", "c": "copy:", "v": "paste:", "x": "cut:", "z": "undo:"]
            if let action = actions[key], NSApp.sendAction(NSSelectorFromString(action), to: nil, from: self) { return true }
        }
        return super.performKeyEquivalent(with: event)
    }
}

final class MediaWindow: NSWindow, NSWindowDelegate, WKNavigationDelegate {
    let page: WKWebView
    weak var owner: Center?
    let transfer: String
    var first: [String: Any]?
    var nextPart = 0
    var closed = false
    var loaded = false

    // 新的全屏请求替换上一份预览。系统标题栏支持缩放、移屏及原生全屏，不移动侧栏。
    init(transfer: String, part: [String: Any]) {
        self.transfer = transfer
        first = part
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        page = WKWebView(frame: .zero, configuration: config)
        let area = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) }?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 900, height: 600)
        super.init(contentRect: area.insetBy(dx: 18, dy: 28), styleMask: [.titled, .closable, .resizable, .miniaturizable],
                   backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        title = (part["mime"] as? String)?.hasPrefix("video/") == true ? "视频预览" : "图片预览"
        backgroundColor = .black
        collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
        delegate = self
        contentView = page
        page.navigationDelegate = self
        // 页面只能展示本次管道的 Blob，不接受外链、插件权限、文件路径和网页脚本。
        page.loadHTMLString("""
          <!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src blob:; media-src blob:; base-uri 'none'; form-action 'none'">
          <style>body{margin:0;display:flex;min-height:100vh;background:#111318;color:#ddd;font:15px system-ui}
          img,video,span{margin:auto}img,video{max-width:100vw;max-height:100vh}video{width:100vw;height:100vh}
          img{cursor:zoom-in}img.original{max-width:none;max-height:none;cursor:zoom-out}</style></head>
          <body><span>正在打开预览…</span></body></html>
          """, baseURL: nil)
        NSApp.unhideWithoutActivation()
        NSApp.activate(ignoringOtherApps: true)
        makeKeyAndOrderFront(nil)
    }

    // 等空白页就绪后再提交首块，后续数据由上一块的确认驱动。
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let part = first { first = nil; receive(part) }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = !loaded && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
        if allowed { loaded = true }
        decisionHandler(allowed ? .allow : .cancel)
    }

    // 只向插件确认传输序号，不回传或记录媒体内容。窗口已关闭也要解除等待，停止后续块。
    static func acknowledge(_ part: [String: Any], _ ok: Bool) {
        guard let transfer = part["transfer"] as? String, let index = part["index"] as? Int else { return }
        let ack: [String: Any] = ["transfer": transfer, "index": index, "ok": ok]
        let reply: [String: Any] = ["id": 1, "name": "media-ack", "input": ack]
        if var data = try? JSONSerialization.data(withJSONObject: reply) {
            data.append(10)
            FileHandle.standardOutput.write(data)
        }
    }

    // 脚本固定，二进制数据经参数桥传入。图像点击切换原图，视频恢复侧栏进度且可拖动进度条。
    func receive(_ part: [String: Any]) {
        guard !closed, part["transfer"] as? String == transfer else { Self.acknowledge(part, false); return }
        // 面板重载或切换工单可能中断传输。后续分块长时间未到时关闭等待窗口并释放内存。
        nextPart += 1
        if part["last"] as? Bool != true {
            let expected = nextPart
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
                if let self, !self.closed, self.nextPart == expected { self.close() }
            }
        }
        page.callAsyncJavaScript("""
          const bytes = atob(part.base64)
          const chunk = new Uint8Array(bytes.length)
          for (let i = 0; i < bytes.length; ++i) chunk[i] = bytes.charCodeAt(i)
          window.parts ??= []
          window.parts.push(chunk)
          if (!part.last) {
            document.body.textContent = ''
            const progress = document.createElement('span')
            progress.textContent = '正在打开预览 · ' + Math.floor((part.index + 1) * chunk.length * 100 / part.size) + '%'
            document.body.append(progress)
            return true
          }
          const blob = new Blob(window.parts, {type:part.mime})
          window.parts = []
          const video = part.mime.startsWith('video/')
          const media = document.createElement(video ? 'video' : 'img')
          media.onerror = () => { const note = document.createElement('span'); note.textContent = '当前格式无法预览'; document.body.replaceChildren(note) }
          if (video) {
            media.controls = true
            media.onloadedmetadata = () => {
              if (part.position > 0 && part.position < media.duration) media.currentTime = part.position
              media.play().catch(() => {})
            }
          } else media.onclick = () => media.classList.toggle('original')
          media.src = URL.createObjectURL(blob)
          document.body.replaceChildren(media)
          return true
          """, arguments: ["part": part], in: nil, in: .page) { [weak self] result in
            if case .success = result, self?.closed == false { MediaWindow.acknowledge(part, true) }
            else { MediaWindow.acknowledge(part, false); self?.close() }
        }
    }

    // Esc 和关闭快捷键只关闭媒体，保留 task board 和原工作区。
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.keyCode == 53 || (event.modifierFlags.contains(.command) && event.charactersIgnoringModifiers == "w") {
            if styleMask.contains(.fullScreen) { toggleFullScreen(nil) } else { close() }
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
    func windowWillClose(_ notification: Notification) {
        closed = true
        if let part = first { Self.acknowledge(part, false); first = nil }
        page.pauseAllMediaPlayback()
        contentView = nil
        if owner?.preview === self { owner?.preview = nil }
    }
}

// 页面只有内联资源。所有消息都来自主文档，通讯仅使用子进程管道，退出时不保留网页存储或历史。
final class Center: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, NSWindowDelegate {
    let window = CenterWindow()
    var preview: MediaWindow?
    var serial = 0
    private var jiraRequest: Int?
    private var jiraAuthorization: String?
    var replies: [Int: (Any?, String?) -> Void] = [:]
    var loaded = false
    let page: WKWebView
    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        page = WKWebView(frame: .zero, configuration: config)
        super.init()
        page.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "taskBoard")
        page.navigationDelegate = self
        window.delegate = self
        // 让看板填满系统内容区，用户调整窗口大小时由 WebKit 自动重排。
        window.contentView = page
    }

    // 仅允许首次内联加载。外部链接需要系统确认，不能替换带有任务桥的文档。
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = !loaded && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
        if allowed { loaded = true }
        decisionHandler(allowed ? .allow : .cancel)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { NSApp.terminate(nil) }
    // 关闭只收起看板，继续处理已交给 worker 的请求，并保留当前任务和筛选。
    func windowWillClose(_ notification: Notification) {
        jiraRequest = nil
        jiraAuthorization = nil
        window.rememberFrame()
        page.pauseAllMediaPlayback()
        page.evaluateJavaScript("window.dispatchEvent(new Event('center-closed'))")
    }
    // 移动、调整大小和手动恢复时同步外框，不依赖进程退出才保存。
    func windowDidMove(_ notification: Notification) { window.rememberFrame() }
    func windowDidResize(_ notification: Notification) { window.rememberFrame() }
    func windowDidDeminiaturize(_ notification: Notification) { window.screenLayoutChanged() }

    // 仅处理手动入口发来的展示消息。重复打开时复用页面和未结束的请求。
    func show() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.screenLayoutChanged()
        if NSApp.isHidden { NSApp.unhideWithoutActivation() }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(page)
        page.evaluateJavaScript("window.dispatchEvent(new Event('center-shown'))")
    }

    // 严格限制协议大小和在途数量，不能将请求正文、凭据、绝对路径或原始错误写入诊断。
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
              let name = body["name"] as? String, replies.count < 128 else { replyHandler(nil, "invalid"); return }
        // 收起时保留渲染好的列表，避免下一次打开重新编译脚本和启动 WebKit。
        if name == "dismiss" {
            window.close()
            replyHandler(NSNull(), nil)
            return
        }
        if name == "load-error" {
            replyHandler(NSNull(), nil)
            NSApp.terminate(nil)
            return
        }
        if name == "external-link" {
            guard let value = body["input"] as? String, let url = URL(string: value),
                  ["https","http"].contains(url.scheme), let host = url.host, url.user == nil, url.password == nil else {
                replyHandler(nil, "invalid"); return
            }
            // 只接受本次手动请求由 worker 签发的单次地址。普通工单链接仍需用户确认。
            if value == jiraAuthorization && value.hasPrefix("https://auth.atlassian.com/authorize?") {
                jiraAuthorization = nil
                replyHandler(window.isVisible && NSWorkspace.shared.open(url), nil)
                return
            }
            if host == "auth.atlassian.com" && url.path == "/authorize" {
                replyHandler(false, nil)
                return
            }
            let alert = NSAlert()
            alert.messageText = "在浏览器中打开链接？"
            alert.informativeText = host
            alert.addButton(withTitle: "打开")
            alert.addButton(withTitle: "取消")
            if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(url) }
            replyHandler(NSNull(), nil)
            return
        }
        serial += 1
        let request: [String: Any] = ["id": serial, "name": name, "input": body["input"] ?? NSNull()]
        guard var data = try? JSONSerialization.data(withJSONObject: request), data.count < 1048576 else {
            replyHandler(nil, "invalid"); return
        }
        if name == "jira-start" { jiraRequest = serial; jiraAuthorization = nil }
        if name == "jira-cancel" { jiraRequest = nil; jiraAuthorization = nil }
        replies[serial] = replyHandler
        data.append(10)
        FileHandle.standardOutput.write(data)
    }

    // 按流水号配对，不要求不同来源的响应有序。窗口被再次唤起时复用原来的输入及筛选。
    func receive(_ line: String) {
        guard let data = line.data(using: .utf8), let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return }
        // 只有首块可以创建窗口，关窗后迟到的数据不得重新唤起预览。
        if let part = result["preview"] as? [String: Any], let transfer = part["transfer"] as? String {
            if part["index"] as? Int == 0 {
                preview?.close()
                preview = MediaWindow(transfer: transfer, part: part)
                preview?.owner = self
            } else if let preview { preview.receive(part) }
            else { MediaWindow.acknowledge(part, false) }
            return
        }
        if result["show"] as? Bool == true { show(); return }
        // 仅分派固定的刷新事件，禁止将消息数据拼接成脚本。
        if let change = result["change"] as? String {
            if change == "reset" { preview?.close(); page.evaluateJavaScript("window.dispatchEvent(new Event('center-reset'))") }
            if change == "updated" { page.evaluateJavaScript("window.dispatchEvent(new Event('center-updated'))") }
            return
        }
        if let id = result["id"] as? Int, let reply = replies.removeValue(forKey: id) {
            if id == jiraRequest {
                jiraRequest = nil
                if let response = result["value"] as? [String: Any], response["ok"] as? Bool == true,
                   let value = response["value"] as? [String: Any] { jiraAuthorization = value["url"] as? String }
            }
            if result["ok"] as? Bool == true { reply(result["value"] ?? NSNull(), nil) }
            else { reply(nil, "unavailable") }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// 只载入与程序一起打包的静态面板，不接受命令行指定的文件、脚本或网址。
let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
// 只在原生进程中读取随包安装的三个固定资源。缺少任何文件时退出，不加载部分页面或远程替代脚本。
guard let template = try? String(contentsOf: root.appendingPathComponent("task-board.html"), encoding: .utf8),
      let styles = try? String(contentsOf: root.appendingPathComponent("panel/styles.css"), encoding: .utf8),
      let script = try? String(contentsOf: root.appendingPathComponent("panel/task-board.mjs"), encoding: .utf8)
else { exit(2) }
// 仅在模板内替换 nonce，避免改动脚本字面量。转义结束标签，保持脚本与样式的边界。
let document = template.replacingOccurrences(of: "taskboard", with: UUID().uuidString)
    .replacingOccurrences(of: "/* 内嵌任务样式 */", with: styles.replacingOccurrences(of: "</style", with: "<\\/style", options: .caseInsensitive))
    .replacingOccurrences(of: "/* 内嵌任务脚本 */", with: script.replacingOccurrences(of: "</script", with: "<\\/script", options: .caseInsensitive))
let center = Center()
center.page.loadHTMLString(document, baseURL: nil)
// 父进程停止、插件更新或停用时管道关闭，不能遗留脱离宿主的任务窗口。
DispatchQueue.global().async {
    while let line = readLine() { DispatchQueue.main.async { center.receive(line) } }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
