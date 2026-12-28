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
        // Check the bytes: Foundation may already have dropped the BOM while decoding.
        hadBOM = data.starts(with: [0xEF, 0xBB, 0xBF])
        if hadBOM, s.unicodeScalars.first == "\u{FEFF}" { s.unicodeScalars.removeFirst() }
        text = s
        savedText = s
    }

    override func data(ofType typeName: String) throws -> Data {
        return Data(((hadBOM ? "\u{FEFF}" : "") + text).utf8)
    }

    /// savedText only moves on once the file is really written, so a failed save still counts as unsaved.
    override func save(to url: URL, ofType typeName: String, for saveOperation: NSDocument.SaveOperationType,
                       completionHandler: @escaping (Error?) -> Void) {
        let written = text
        super.save(to: url, ofType: typeName, for: saveOperation) { error in
            if error == nil { self.savedText = written }
            completionHandler(error)
        }
    }

    // The Save and Close menu items don't pass through the web view, so store a grid cell being typed in first.
    override func save(_ sender: Any?) {
        commitOpenCell { super.save(sender) }
    }

    override func canClose(withDelegate delegate: Any, shouldClose shouldCloseSelector: Selector?, contextInfo: UnsafeMutableRawPointer?) {
        commitOpenCell { super.canClose(withDelegate: delegate, shouldClose: shouldCloseSelector, contextInfo: contextInfo) }
    }

    private func commitOpenCell(then done: @escaping () -> Void) {
        guard let wc = windowControllers.first as? DocumentWindowController else { return done() }
        wc.commitOpenCell(then: done)
    }

    override func revert(toContentsOf url: URL, ofType typeName: String) throws {
        try super.revert(toContentsOf: url, ofType: typeName)
        for case let wc as DocumentWindowController in windowControllers { wc.sendInit() }
    }

    /// Called by the web view after every edit.
    func textDidChange(_ newText: String) {
        // Compare bytes: == treats differently composed accents as equal.
        guard !newText.utf8.elementsEqual(text.utf8) else { return }
        text = newText
        updateChangeCount(newText.utf8.elementsEqual(savedText.utf8) ? .changeCleared : .changeDone)
    }
}
