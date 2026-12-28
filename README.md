# MD Reader

A small macOS app for reading and lightly editing Markdown files with a screen reader. Each file opens in its own window. Headings, lists, block quotes and links are real HTML elements, so VoiceOver's rotor and heading navigation work. Tables can be shown three ways, one of which is the Accessible Grid.

## Build

You need macOS 13 or later and Xcode (or the Xcode command line tools).

```
./build.sh             # builds "build/MD Reader.app"
./build.sh --install   # also copies it to /Applications
```

To make it the default for .md files: in Finder, Get Info on any .md file, choose MD Reader under "Open with", then Change All.

For development: `swift run` works because the app finds `web/` next to the sources. You can also open `Package.swift` in Xcode. The web view can be inspected from Safari's Develop menu.

Parser tests: `node --test tests/md.test.cjs`

## Keys

| Keys | Action |
|---|---|
| Cmd+O | Open |
| Cmd+E | Editing on or off |
| Cmd+Shift+M | Show or hide Markdown symbols |
| Cmd+Option+1 / 2 / 3 | Current table as table / linear / grid. While editing: open the table under the caret in a pop-up in that view |
| Cmd+Option+Shift+1 / 2 / 3 | Default view for all tables |
| Cmd+S | Save (the only way a file is saved) |
| Cmd+W | Close (asks if there are unsaved changes) |

Reading (when not editing): the document is one read-only text area, so arrows, Shift+arrows and selection work as in any text field and the screen reader reads them itself, including in focus mode. Typing does nothing. On top of that:

| Keys | Action |
|---|---|
| H, 1 to 6 | Next heading, next heading at that level |
| K / L / I | Next link / list / list item |
| T / Q / G / X | Next table / block quote / graphic / check box |
| Shift with any of these | Previous instead of next |
| Enter | Open the link at the caret |
| Tab on a table's summary line | Move into the table (Escape comes back) |

The same keys work with Option held down. While editing, only the Option versions work (plain letters type), and they find their targets in the Markdown source: links are `[text](url)`, `[text][ref]`, `<https://…>` and bare `https://` addresses, graphics are `![alt]`, and code blocks are skipped.

After a caret move, in either mode, the app says what you entered or left: "heading level 2", "list item 3 of 5", with ", level 2" for nested lists and ", checked" or ", not checked" for tasks, "block quote", "code block, python", "table", and "out of list" and so on. It only speaks when that changes, so moving within one paragraph or list item says nothing extra. While editing, this comes from the source as it is now, so a list item you have just typed is counted. When reading, a character or word move into a link, bold, italic, code or strikethrough also says which. These are queued announcements, so they follow the screen reader's own speech. VoiceOver's Quick Nav must be off for the letter keys to reach the app.

The current table is the one that holds keyboard focus. If focus is not in a table, it's the last table you were in, or the only table in the file. Each table also has a View pop-up button above it.

## How it behaves

- Symbols hidden: the normal rendered document.
- Symbols shown: each block shows its exact source text, including inline markup, but keeps its role (heading level, list, quote). VoiceOver still announces a heading while it reads `## Setup`.
- Editing: the whole file becomes one plain text area holding the Markdown source, with no styling, so it reads and moves like any text field. The caret stays on the same line when you switch editing on or off. Line endings (LF or CRLF) are kept when saving.
- Tables while editing: tables are plain pipe text in the text area. To edit one as a table, put the caret on any of its lines and press Cmd+Option+1, 2 or 3; it opens in a pop-up in table, linear or grid view, with the same view remembered as in reading. Cells can be edited in all three views. Editing a cell rewrites only that table, as a tidy pipe table, and any `|` you type is escaped as `\|`. Escape or the Close button closes the pop-up and puts the caret back at the table's first line.
- Linear view: one line per cell. Only the first row has `Header: ` labels; change `LINEAR_LABELS` in `web/app.js` to `"everyRow"` or `"none"`.
- The app remembers the default table view and the symbols setting. Per-table view choices are remembered for each file and table number.
- Links open in your browser. Links to other .md files open in MD Reader. Links to local documents, images and folders open in their usual app; anything else local, such as an app or script, is only shown in Finder. `#section` links go to that heading. Raw HTML in a file is shown as text and is never run.

## Files

| Path | Purpose |
|---|---|
| `Sources/MDReader/` | Swift: app, menus, document (open/save), window with WKWebView |
| `web/md.js` | Wraps markdown-it. Tracks the source line range of every block, which makes editing in place safe |
| `web/vendor/markdown-it/` | markdown-it 14.3.3 (MIT), vendored because the page's CSP blocks remote scripts |
| `web/app.js` | Rendering, table views, editing, keyboard commands |
| `web/vendor/accessible-grid/` | Copy of Accessible Grid v0.25.0 |
| `tests/md.test.cjs` | Parser and write-back tests |

## Known limits

- Parsing is markdown-it (CommonMark plus GFM tables and strikethrough). Bare `www.` addresses and bare file names such as `README.md` are not turned into links; `http(s)://` addresses are. Reference definitions (`[id]: url`) are hidden when symbols are off and appear as their own blocks when symbols are on. Lines you don't edit are written back unchanged.
- Table view choices are stored by table number, so adding a table above another one moves the remembered choice.

## Licence

GPL-3.0-or-later; see `LICENSE`. markdown-it in `web/vendor/markdown-it/` keeps its own MIT licence.
