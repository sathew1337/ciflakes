// Renders an SVG to PNG with WebKit (macOS only). Used for the research chart:
//   swift scripts/svg2png.swift docs/flaky-hours-2026-12.svg docs/flaky-hours-2026-12.png 1200 675 1
// The last argument multiplies the screen's own scale, so 1 gives 2400x1350 on a Retina Mac.
import Cocoa
import WebKit
let a = CommandLine.arguments
let input = URL(fileURLWithPath: a[1]), out = URL(fileURLWithPath: a[2])
let W = Double(a[3])!, H = Double(a[4])!, S = Double(a[5])!
class Del: NSObject, WKNavigationDelegate {
  func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
      let c = WKSnapshotConfiguration(); c.rect = w.bounds; c.snapshotWidth = NSNumber(value: W * S)
      w.takeSnapshot(with: c) { img, err in
        guard let img = img, let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("error", err as Any); exit(1) }
        let rep = NSBitmapImageRep(cgImage: cg)
        try! rep.representation(using: .png, properties: [:])!.write(to: out)
        print("wrote", out.path, rep.pixelsWide, "x", rep.pixelsHigh); exit(0)
      }
    }
  }
}
let app = NSApplication.shared; app.setActivationPolicy(.prohibited)
let rect = NSRect(x: 0, y: 0, width: W, height: H)
let wv = WKWebView(frame: rect, configuration: WKWebViewConfiguration())
let win = NSWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false); win.contentView = wv
let d = Del(); wv.navigationDelegate = d
let html = "<!doctype html><html><head><style>html,body{margin:0;background:#fff}svg{display:block}</style></head><body>" + (try! String(contentsOf: input, encoding: .utf8)) + "</body></html>"
wv.loadHTMLString(html, baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { print("timeout"); exit(3) }
app.run()
