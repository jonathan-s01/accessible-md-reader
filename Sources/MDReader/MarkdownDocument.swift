import AppKit

/// One .md file. Saves only on Cmd+S (no autosave, no versions).
@objc(MarkdownDocument)
final class MarkdownDocument: NSDocument {
    private(set) var text = ""
    private var savedText = ""
    private var hadBOM = false

    override class var autosavesInPlace: Bool { false }
    override class var preservesVersions: Bool { false }

    override func makeWindowControllers() {
        let controller = DocumentWindowController()
        addWindowController(controller)
        controller.loadPage()
    }

    override func read(from data: Data, ofType typeName: String) throws {
        // Refuse other encodings; lossy decoding would corrupt the file on the next save.
        guard var s = String(data: data, encoding: .utf8) else {
            throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        hadBOM = s.hasPrefix("\u{FEFF}")
        if hadBOM { s.removeFirst() }
        text = s
        savedText = s
    }

    override func data(ofType typeName: String) throws -> Data {
        savedText = text
        return Data(((hadBOM ? "\u{FEFF}" : "") + text).utf8)
    }

    override func revert(toContentsOf url: URL, ofType typeName: String) throws {
        try super.revert(toContentsOf: url, ofType: typeName)
        for case let wc as DocumentWindowController in windowControllers { wc.sendInit() }
    }

    /// Called by the web view after every edit.
    func textDidChange(_ newText: String) {
        guard newText != text else { return }
        text = newText
        updateChangeCount(newText == savedText ? .changeCleared : .changeDone)
    }
}
