// Read-only snapshot of the controls the accessibility tree reports, for agent-kvm.
//
// Privacy rules, enforced here and not by policy:
//   * Text VALUES are never read: only title / description, so typed text is never exported.
//   * Secure (password) text fields are skipped entirely, by subrole.
//   * Only the four control roles agent-kvm detects are kept (AXTextField counts as AXTextArea).
//   * Only elements whose centre lies on the window that is actually on top there are kept, so hidden controls are not reported.
import AppKit
import ApplicationServices
import Foundation

let wantedRoles: [String: String] = [
    "AXButton": "AXButton", "AXLink": "AXLink", "AXTextArea": "AXTextArea", "AXTextField": "AXTextArea", "AXDisclosureTriangle": "AXDisclosureTriangle",
]
private let maxDepth = 40
private let maxElements = 6000

private func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? (value as? T) : nil
}

private func point(_ value: AXValue?) -> CGPoint? { var p = CGPoint.zero; return value.flatMap { AXValueGetValue($0, .cgPoint, &p) ? p : nil } }
private func size(_ value: AXValue?) -> CGSize? { var s = CGSize.zero; return value.flatMap { AXValueGetValue($0, .cgSize, &s) ? s : nil } }

struct Window { let pid: Int32; let rect: CGRect }

func onScreenWindows() -> [Window] {
    let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
    return info.compactMap { w in
        guard let pid = w[kCGWindowOwnerPID as String] as? Int32, let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return nil }
        let alpha = (w[kCGWindowAlpha as String] as? Double) ?? 1
        return alpha > 0.05 ? Window(pid: pid, rect: CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)) : nil
    }
}

func takeSnapshot() -> [String: Any] {
    let trusted = AXIsProcessTrusted()
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    var elements: [[String: Any]] = []
    if trusted {
        let windows = onScreenWindows()
        func topPid(at p: CGPoint) -> Int32? { windows.first { $0.rect.contains(p) }?.pid }
        func walk(_ el: AXUIElement, pid: Int32, app: String, depth: Int) {
            if depth > maxDepth || elements.count >= maxElements { return }
            let subrole: String? = attribute(el, kAXSubroleAttribute)
            if subrole != "AXSecureTextField", let role: String = attribute(el, kAXRoleAttribute), let mapped = wantedRoles[role],
               let pos = point(attribute(el, kAXPositionAttribute)), let sz = size(attribute(el, kAXSizeAttribute)), sz.width > 1, sz.height > 1 {
                let centre = CGPoint(x: pos.x + sz.width / 2, y: pos.y + sz.height / 2)
                if mainBounds.contains(centre), topPid(at: centre) == pid {
                    let title: String = attribute(el, kAXTitleAttribute) ?? attribute(el, kAXDescriptionAttribute) ?? ""
                    elements.append(["role": mapped, "title": title, "x": pos.x, "y": pos.y, "w": sz.width, "h": sz.height, "app": app, "pid": Int(pid)])
                }
            }
            let kids: [AXUIElement] = attribute(el, kAXChildrenAttribute) ?? []
            for kid in kids { walk(kid, pid: pid, app: app, depth: depth + 1) }
        }
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy != .prohibited {
            walk(AXUIElementCreateApplication(app.processIdentifier), pid: app.processIdentifier, app: app.localizedName ?? "?", depth: 0)
        }
    }
    let scale = NSScreen.main?.backingScaleFactor ?? 1
    return ["trusted": trusted, "display": ["w": mainBounds.width, "h": mainBounds.height, "scale": scale], "count": elements.count, "elements": elements]
}
