import AppKit

enum MainMenu {
    static func build() -> NSMenu {
        let main = NSMenu()

        // App
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About MD Reader", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide MD Reader", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit MD Reader", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        add(appMenu, "MD Reader", to: main)

        // File
        let file = NSMenu(title: "File")
        file.addItem(withTitle: "Open…", action: #selector(NSDocumentController.openDocument(_:)), keyEquivalent: "o")
        let recent = NSMenu(title: "Open Recent")
        recent.addItem(withTitle: "Clear Menu", action: #selector(NSDocumentController.clearRecentDocuments(_:)), keyEquivalent: "")
        let recentItem = NSMenuItem(title: "Open Recent", action: nil, keyEquivalent: "")
        recentItem.submenu = recent
        file.addItem(recentItem)
        file.addItem(.separator())
        file.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        file.addItem(withTitle: "Save", action: #selector(NSDocument.save(_:)), keyEquivalent: "s")
        file.addItem(withTitle: "Revert to Saved", action: #selector(NSDocument.revertToSaved(_:)), keyEquivalent: "")
        add(file, "File", to: main)

        // Edit (required for copy/paste/undo inside the web view)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(item("Redo", Selector(("redo:")), "z", [.command, .shift]))
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        add(edit, "Edit", to: main)

        // View
        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Editing", action: #selector(DocumentWindowController.toggleEditing(_:)), keyEquivalent: "e")
        view.addItem(item("Show Markdown Symbols", #selector(DocumentWindowController.toggleSymbols(_:)), "m", [.command, .shift]))
        view.addItem(.separator())
        view.addItem(item("Current Table as Table", #selector(DocumentWindowController.tableNormal(_:)), "1", [.command, .option]))
        view.addItem(item("Current Table as Linear", #selector(DocumentWindowController.tableLinear(_:)), "2", [.command, .option]))
        view.addItem(item("Current Table as Grid", #selector(DocumentWindowController.tableGrid(_:)), "3", [.command, .option]))
        view.addItem(.separator())
        let def = NSMenu(title: "Default Table View")
        def.addItem(withTitle: "Table", action: #selector(DocumentWindowController.defaultNormal(_:)), keyEquivalent: "")
        def.addItem(withTitle: "Linear", action: #selector(DocumentWindowController.defaultLinear(_:)), keyEquivalent: "")
        def.addItem(withTitle: "Grid", action: #selector(DocumentWindowController.defaultGrid(_:)), keyEquivalent: "")
        let defItem = NSMenuItem(title: "Default Table View", action: nil, keyEquivalent: "")
        defItem.submenu = def
        view.addItem(defItem)
        add(view, "View", to: main)

        // Window
        let window = NSMenu(title: "Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        window.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        add(window, "Window", to: main)
        NSApp.windowsMenu = window

        return main
    }

    private static func item(_ title: String, _ action: Selector, _ key: String, _ mods: NSEvent.ModifierFlags) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.keyEquivalentModifierMask = mods
        return i
    }

    private static func add(_ menu: NSMenu, _ title: String, to main: NSMenu) {
        let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        i.submenu = menu
        main.addItem(i)
    }
}
