// A one-window WKWebView shell around the always-on wt-tree daemon.
// Its whole job is to be a dock icon: same page as http://localhost:10450,
// but with its own icon, its own window, and no browser chrome.

import AppKit
import WebKit

let defaultURL = URL(string: ProcessInfo.processInfo.environment["WT_TREE_URL"]
                       ?? "http://localhost:10450")!

// With .fullSizeContentView the web view sits under the (transparent) titlebar
// and swallows the mouse-downs that would drag the window. This invisible strip
// sits over the titlebar area and hands them back to the window.
final class DragStrip: NSView {
  override func mouseDown(with event: NSEvent) {
    if event.clickCount == 2 { window?.performZoom(nil); return }
    window?.performDrag(with: event)
  }
}

final class Controller: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var web: WKWebView!
  var banner: NSTextField!

  func applicationDidFinishLaunching(_: Notification) {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .default()
    web = WKWebView(frame: .zero, configuration: cfg)
    web.navigationDelegate = self
    web.allowsBackForwardNavigationGestures = true
    if web.responds(to: Selector(("setInspectable:"))) { web.setValue(true, forKey: "inspectable") }

    banner = NSTextField(labelWithString: "")
    banner.alignment = .center
    banner.font = .systemFont(ofSize: 13)
    banner.textColor = .secondaryLabelColor
    banner.isHidden = true

    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                      backing: .buffered, defer: false)
    window.title = "wt-tree"
    window.titlebarAppearsTransparent = true
    window.minSize = NSSize(width: 720, height: 480)
    window.setFrameAutosaveName("wt-tree-main")

    let content = window.contentView!
    let drag = DragStrip()
    for v in [web!, banner!, drag] {
      v.translatesAutoresizingMaskIntoConstraints = false
      content.addSubview(v)
    }
    let below = window.contentLayoutGuide as! NSLayoutGuide  // content area minus titlebar
    NSLayoutConstraint.activate([
      web.topAnchor.constraint(equalTo: content.topAnchor),
      web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
      web.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      banner.centerXAnchor.constraint(equalTo: content.centerXAnchor),
      banner.centerYAnchor.constraint(equalTo: content.centerYAnchor),
      drag.topAnchor.constraint(equalTo: content.topAnchor),
      drag.bottomAnchor.constraint(equalTo: below.topAnchor),
      drag.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      drag.trailingAnchor.constraint(equalTo: content.trailingAnchor),
    ])

    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    installMenu()
    load()
  }

  func load() {
    banner.isHidden = true
    web.load(URLRequest(url: defaultURL, cachePolicy: .reloadIgnoringLocalCacheData))
  }

  @objc func reload() { load() }

  // The daemon is a KeepAlive LaunchAgent, so an unreachable page usually means
  // it is mid-restart: say so, and retry on its own for a bit.
  func webView(_: WKWebView, didFail _: WKNavigation!, withError e: Error) { failed(e) }
  func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError e: Error) { failed(e) }

  var retries = 0
  func failed(_ e: Error) {
    if (e as NSError).code == NSURLErrorCancelled { return }
    banner.stringValue = "Can't reach \(defaultURL.absoluteString) — is the wt-tree agent running?"
    banner.isHidden = false
    guard retries < 10 else { return }
    retries += 1
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.load() }
  }

  func webView(_: WKWebView, didFinish _: WKNavigation!) {
    retries = 0
    banner.isHidden = true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_: NSApplication) -> Bool { true }

  func installMenu() {
    let main = NSMenu()

    let appItem = NSMenuItem()
    let app = NSMenu()
    app.addItem(withTitle: "About wt-tree", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    app.addItem(.separator())
    app.addItem(withTitle: "Hide wt-tree", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    app.addItem(withTitle: "Quit wt-tree", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = app
    main.addItem(appItem)

    let viewItem = NSMenuItem()
    let view = NSMenu(title: "View")
    view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
    view.items.last?.target = self
    view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    view.items.last?.keyEquivalentModifierMask = [.command, .control]
    viewItem.submenu = view
    main.addItem(viewItem)

    let editItem = NSMenuItem()
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit
    main.addItem(editItem)

    NSApp.mainMenu = main
  }
}

let appDelegate = Controller()
let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.regular)
nsApp.delegate = appDelegate
nsApp.run()
