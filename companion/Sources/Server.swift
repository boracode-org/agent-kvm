// A tiny read-only HTTP server. Every request must carry `Authorization: Bearer <pairing token>`; the token is made on first run and never leaves the Mac except
// when its owner copies it from the menu or runs `--print-token`. It listens on loopback unless the owner passes `--listen ADDRESS`.
import ApplicationServices
import CryptoKit
import Foundation
import Network
import Security

let companionVersion = "0.1.0"

func loadOrCreateToken(rotate: Bool = false) throws -> String {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("agent-kvm-companion")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let file = dir.appendingPathComponent("token")
    if rotate { try? FileManager.default.removeItem(at: file) }
    if let existing = try? String(contentsOf: file, encoding: .utf8), existing.count >= 32 { return existing.trimmingCharacters(in: .whitespacesAndNewlines) }
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw NSError(domain: "agent-kvm", code: 1) }
    let token = bytes.map { String(format: "%02x", $0) }.joined()
    try token.write(to: file, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    return token
}

/// Constant-time comparison, so the check does not leak how many leading characters matched.
func tokensEqual(_ a: String, _ b: String) -> Bool {
    let x = Array(a.utf8), y = Array(b.utf8)
    guard x.count == y.count else { return false }
    return zip(x, y).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
}

func respond(_ connection: NWConnection, status: Int, body: [String: Any]) {
    let json = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data("{}".utf8)
    let head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")\r\nContent-Type: application/json\r\nContent-Length: \(json.count)\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n"
    connection.send(content: Data(head.utf8) + json, completion: .contentProcessed { _ in connection.cancel() })
}

func handle(_ connection: NWConnection, token: String) {
    connection.start(queue: .global())
    connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
        guard let data, let text = String(data: data, encoding: .utf8) else { return respond(connection, status: 400, body: ["ok": false, "error": "bad request"]) }
        let lines = text.components(separatedBy: "\r\n")
        let parts = (lines.first ?? "").split(separator: " ")
        let bearer = lines.first { $0.lowercased().hasPrefix("authorization:") }?.split(separator: " ", maxSplits: 2).dropFirst(2).first.map(String.init) ?? ""
        guard parts.count >= 2, parts[0] == "GET" else { return respond(connection, status: 405, body: ["ok": false, "error": "read-only: GET only"]) }
        // Challenge-response, answered WITHOUT a token: the client sends a random nonce and gets back HMAC-SHA256(token, nonce). The client checks it before it ever sends the
        // token, so another local program that grabbed this port first (and cannot compute the proof) never receives the token.
        if parts[1].hasPrefix("/v1/hello?nonce=") {
            let nonce = String(parts[1].dropFirst("/v1/hello?nonce=".count))
            guard nonce.count >= 16, nonce.count <= 64, nonce.allSatisfy({ $0.isHexDigit }) else { return respond(connection, status: 400, body: ["ok": false, "error": "bad nonce"]) }
            let mac = HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: SymmetricKey(data: Data(token.utf8)))
            return respond(connection, status: 200, body: ["ok": true, "proof": mac.map { String(format: "%02x", $0) }.joined()])
        }
        guard tokensEqual(bearer, token) else { return respond(connection, status: 401, body: ["ok": false, "error": "missing or wrong pairing token"]) }
        switch parts[1].split(separator: "?").first.map(String.init) ?? "" {
        case "/v1/status": respond(connection, status: 200, body: ["ok": true, "version": companionVersion, "trusted": AXIsProcessTrusted()])
        case "/v1/snapshot": respond(connection, status: 200, body: ["ok": true, "snapshot": takeSnapshot()])
        default: respond(connection, status: 404, body: ["ok": false, "error": "unknown path"])
        }
    }
}

/// The token travels in a plain HTTP header, so the server only ever listens on loopback (127.0.0.0/8). To reach it from another machine, tunnel over SSH:
///   ssh -N -L 8744:127.0.0.1:8744 user@the-mac
func isLoopback(_ address: String) -> Bool {
    let octets = address.split(separator: ".").compactMap { Int($0) }
    return octets.count == 4 && octets[0] == 127 && octets.allSatisfy { (0...255).contains($0) }
}

func startServer(listen: String, port: UInt16, token: String) throws -> NWListener {
    guard isLoopback(listen) else {
        throw NSError(domain: "agent-kvm", code: 3, userInfo: [NSLocalizedDescriptionKey: "refusing to listen on \(listen): the pairing token is sent in cleartext, so only loopback is allowed. Tunnel with: ssh -N -L \(port):127.0.0.1:\(port) user@this-mac"])
    }
    let parameters = NWParameters.tcp
    guard let address = IPv4Address(listen), let nwPort = NWEndpoint.Port(rawValue: port) else { throw NSError(domain: "agent-kvm", code: 2, userInfo: [NSLocalizedDescriptionKey: "bad --listen address"]) }
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(address), port: nwPort)
    let listener = try NWListener(using: parameters)
    listener.newConnectionHandler = { handle($0, token: token) }
    listener.start(queue: .global())
    return listener
}
