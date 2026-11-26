// agent-kvm companion: lets the OWNER of a Mac give agent-kvm the accessibility tree, once, on purpose.
//
//   AgentKVMCompanion                    run as a menu-bar app; asks for Accessibility the standard way (the person at the Mac approves it)
//   AgentKVMCompanion --dump             print one snapshot as JSON and exit (exit 3 if Accessibility is not granted)
//   AgentKVMCompanion --print-token      print the pairing token and exit (run this yourself; never share it)
//   AgentKVMCompanion --rotate-token     replace the pairing token with a new one (do this if it may have leaked)
//   AgentKVMCompanion --port N           port to listen on (default 8744), loopback only; reach it from another machine with an SSH tunnel
//                                        (ssh -N -L 8744:127.0.0.1:8744 user@the-mac). The token is sent in cleartext, so non-loopback is refused.
import AppKit
import ApplicationServices
import Foundation
import Network

let arguments = CommandLine.arguments
func option(_ name: String) -> String? { arguments.firstIndex(of: name).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil } }

if arguments.contains("--dump") {
    let snapshot = takeSnapshot()
    FileHandle.standardOutput.write((try JSONSerialization.data(withJSONObject: snapshot, options: [.sortedKeys])) + Data("\n".utf8))
    exit((snapshot["trusted"] as? Bool) == true ? 0 : 3)
}

let token = try loadOrCreateToken(rotate: arguments.contains("--rotate-token"))
if arguments.contains("--print-token") { print(token); exit(0) }

let listenAddress = option("--listen") ?? "127.0.0.1"
let port = UInt16(option("--port") ?? "8744") ?? 8744
let listener: NWListener
do { listener = try startServer(listen: listenAddress, port: port, token: token) } catch {
    FileHandle.standardError.write(Data("agent-kvm companion: \((error as NSError).localizedDescription)\n".utf8))
    exit(2)
}

final class Delegate: NSObject, NSApplicationDelegate {
    var item: NSStatusItem?
    func applicationDidFinishLaunching(_ note: Notification) {
        // The standard system prompt: it appears for the person at the Mac, who decides. The companion never grants itself anything.
        let trusted = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item?.button?.title = trusted ? "kvm ✓" : "kvm ?"
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: trusted ? "Accessibility granted" : "Accessibility NOT granted: open System Settings > Privacy & Security > Accessibility", action: nil, keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Listening on \(listenAddress):\(port) (read-only)", action: nil, keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Copy pairing token", action: #selector(copyToken), keyEquivalent: "c"))
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        menu.items.forEach { if $0.action == #selector(copyToken) { $0.target = self } }
        item?.menu = menu
    }
    @objc func copyToken() { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(token, forType: .string) }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
_ = listener
app.run()
