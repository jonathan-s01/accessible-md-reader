/*
 * accessible-grid.js
 * Screen-reader-first, table-free accessible data grid.
 *
 * Design goals (from spec):
 *  - No role="grid" and no <table>. Cells are focusable <div>s with a roving
 *    tabindex. All speech is driven by dynamic aria-label on the focused cell
 *    plus an assertive live region for announcements that must fire without
 *    moving focus. This avoids the VoiceOver / NVDA quirks that grid/table
 *    roles introduce.
 *  - Any number of rows/columns, editable or read-only columns, free-text
 *    columns and preset-list (quick-set) columns.
 *  - Cross-browser / cross-platform: Ctrl or Cmd are treated the same, and the
 *    Alt/Option and Shift+letter layers use event.code.
 *
 * Public API:
 *   const grid = AccessibleGrid.create(containerEl, config);
 *   grid.focusCell(r, c); grid.getData(); grid.setOption(name, v);
 *   grid.refresh(); grid.destroy();
 *
 * See INTERFACE.md for the full config contract.
 */
(function (root, factory) {
  if (typeof define === "function" && define.amd) {
    define([], factory);
  } else if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AccessibleGrid = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";

  let instanceSequence = 0;

  function el(tag, cls, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  // Join phrases with ". " without doubling a full stop a phrase already has.
  function sentences(parts) {
    return parts.filter(Boolean).map(String).reduce((out, part) =>
      !out ? part : out + (/[.!?]$/.test(out) ? " " : ". ") + part, "");
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function isPrintable(e) {
    return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  }
  function codeChar(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (code === "BracketLeft") return "[";
    if (code === "BracketRight") return "]";
    return null;
  }
  // Resolve the PHYSICAL key for a modifier-layer command.
  //
  // On macOS, Option is an IME/compose modifier: Option+E/I/U/N/` are dead keys
  // that all report `key === "Dead"`, and other Option combos report the
  // composed character (Option+C -> "ç", Option+R -> "®"). `event.code` is the
  // only layout-independent signal, so it is authoritative here. `event.key` is
  // consulted ONLY when `code` is unavailable, and only when it is a plain
  // alphanumeric — never "Dead" or an accented character, because those cannot
  // be mapped back to one physical key without guessing.
  function physicalKey(e) {
    const fromCode = codeChar(e.code || "");
    if (fromCode) return fromCode;
    if (e.code) return null;
    return /^[a-z0-9]$/i.test(e.key || "") ? e.key.toUpperCase() : null;
  }
  function commonPrefix(strings) {
    if (!strings.length) return "";
    let p = strings[0].toLowerCase();
    for (let i = 1; i < strings.length; i++) {
      const s = strings[i].toLowerCase();
      let j = 0;
      while (j < p.length && j < s.length && p[j] === s[j]) j++;
      p = p.slice(0, j);
      if (!p) break;
    }
    return p;
  }

  function arrayAdapter(rows) {
    return {
      getRowCount() { return rows.length; },
      getValue(r, key) { return rows[r] ? (rows[r][key] ?? "") : ""; },
      setValue(r, key, value) { if (rows[r]) rows[r][key] = value; },
      _rows: rows
    };
  }

  function normalizeHeaders(configCols, headerRowsConfig) {
    if (Array.isArray(headerRowsConfig) && headerRowsConfig.length > 0) {
      const leafCols = configCols.map((c, i) => normalizeColumn(c, i));
      return {
        headerRows: headerRowsConfig,
        leafCols
      };
    }
    const hasSubCols = (configCols || []).some(c => Array.isArray(c.columns) && c.columns.length > 0);
    if (hasSubCols) {
      const topRow = [];
      const leafCols = [];
      configCols.forEach((c) => {
        if (Array.isArray(c.columns) && c.columns.length > 0) {
          topRow.push({ header: c.header || c.label || "", span: c.columns.length });
          c.columns.forEach(sub => leafCols.push(normalizeColumn(sub, leafCols.length)));
        } else {
          topRow.push({ header: c.header || c.label || "", span: 1 });
          leafCols.push(normalizeColumn(c, leafCols.length));
        }
      });
      return {
        headerRows: [
          topRow,
          leafCols.map(c => ({ header: c.header, span: 1, key: c.key }))
        ],
        leafCols
      };
    }
    const leafCols = (configCols || []).map((c, i) => normalizeColumn(c, i));
    return {
      headerRows: [
        leafCols.map(c => ({ header: c.header, span: 1, key: c.key }))
      ],
      leafCols
    };
  }

  // =========================================================================
  function create(container, config) {
    if (!container || container.nodeType !== 1) throw new TypeError("AccessibleGrid.create requires a container Element.");
    if (!config || typeof config !== "object") throw new TypeError("AccessibleGrid.create requires a configuration object.");
    if (!Array.isArray(config.columns) || config.columns.length === 0) throw new TypeError("AccessibleGrid requires at least one column.");

    const instanceId = "agrid-" + (++instanceSequence);
    let destroyed = false;
    const timers = new Set();
    function schedule(callback, delay) {
      if (destroyed) return null;
      const id = setTimeout(() => { timers.delete(id); if (!destroyed) callback(); }, delay);
      timers.add(id);
      return id;
    }
    function cancelScheduled(id) { if (id != null) { clearTimeout(id); timers.delete(id); } }

    const norm = normalizeHeaders(config.columns, config.headerRows);
    // allCols is every configured column. cols is the visible subset every
    // other part of the engine works in, so hiding a column needs no special
    // handling in navigation, selection, find, copy or paste.
    const allCols = norm.leafCols;
    const allHeaderRows = norm.headerRows;
    let cols = allCols;
    let headerRows = allHeaderRows;
    const numHeaderRows = allHeaderRows.length;
    const minRow = -numHeaderRows;

    const baseAdapter = config.adapter || arrayAdapter(config.rows || []);
    // Sorting (opt-in) shows rows in a "view" order. `order` maps each view row
    // to its row in the host's data (null = original order). Everything inside
    // the engine works in view rows through this wrapper, so a sort cannot
    // disturb the host's data or its row order.
    let order = null;
    // The sort's full permutation (null = original order). `order` is this
    // with any filtered-out rows removed, so a filter never loses sort rank.
    let sortOrder = null;
    let orderCount = 0;
    const srcRow = r => (order && r >= 0 && r < order.length ? order[r] : r);
    const adapter = {
      getRowCount: () => (order ? order.length : baseAdapter.getRowCount()),
      getValue: (r, key) => baseAdapter.getValue(srcRow(r), key),
      setValue: (r, key, value) => baseAdapter.setValue(srcRow(r), key, value),
      _rows: baseAdapter._rows
    };
    const rowHeaderKey = config.rowHeaderKey || (cols[0] ? cols[0].key : "");
    let rowHeaderCol = cols.findIndex(c => c.key === rowHeaderKey);
    const undoDepth = Math.max(0, Number.isFinite(config.undoDepth) ? Math.floor(config.undoDepth) : 5);
    const altShortcuts = config.altShortcuts || {};
    // Where popups, the live announcer and dialogs are attached. A grid inside a
    // modal <dialog> must attach them there, because the rest of the page is inert.
    function overlayRoot() {
      const custom = typeof config.overlayParent === "function" ? config.overlayParent() : null;
      return custom || document.body || container;
    }
    const pageSize = Math.max(1, Number.isFinite(config.pageSize) ? Math.floor(config.pageSize) : 10);
    // Global default for whether a quick-set (letter/digit) advances to the row
    // below. Per-column moveOnSelect overrides this. Default true.
    const moveOnSelectDefault = config.moveOnSelect !== false;
    const announcementMoveDelay = Math.max(0, Number.isFinite(config.announcementMoveDelay) ? config.announcementMoveDelay : 160);
    const delayedColumnHeaderDelay = Math.max(0, Number.isFinite(config.delayedColumnHeaderDelay) ? config.delayedColumnHeaderDelay : 1000);
    const opts = Object.assign(
      { speakRowHeaders: true, speakColHeaders: true, speakEntireRowOnMove: false, delayedColumnHeaders: true, announceTriggeredChanges: true, distinctHeaderColors: true, alternateRows: true, alternateColumns: false, speakSections: false },
      config.options || {}
    );
    if (config.announceTriggeredChanges != null) {
      opts.announceTriggeredChanges = config.announceTriggeredChanges;
    }

    if (config.headerRowBg || config.headerBg) {
      container.style.setProperty("--agrid-head-bg", config.headerRowBg || config.headerBg);
    }
    if (config.rowHeaderBg || config.headerColBg) {
      container.style.setProperty("--agrid-row-head-bg", config.rowHeaderBg || config.headerColBg);
    }
    if (config.rowHeaderBgAlt) container.style.setProperty("--agrid-row-head-bg-alt", config.rowHeaderBgAlt);
    if (config.alternateRowBg) container.style.setProperty("--agrid-row-alt-bg", config.alternateRowBg);
    if (config.alternateColumnBg) container.style.setProperty("--agrid-col-alt-bg", config.alternateColumnBg);

    let announceMap = {};
    function buildAnnounceMap() {
      announceMap = {};
      cols.forEach((c, i) => {
        const letter = (c.announceKey || c.header[0] || "").toUpperCase();
        if (!letter) return;
        (announceMap[letter] = announceMap[letter] || []).push(i);
      });
    }
    buildAnnounceMap();

    const NR = () => adapter.getRowCount();
    let NC = cols.length;

    let cur = { r: 0, c: 0 };
    let prev = { r: -1, c: -1 };
    let editing = false;
    const undoStack = [];
    const redoStack = [];
    // true while undo/redo replays a value through the host hook, so the
    // hook's own writes do not rewrite the history being walked.
    let replaying = false;
    let findPopup = null;
    let lastFindQuery = "";
    let lastAnnounce = { letter: null, idx: 0 };
    let listBuf = { key: null, buffer: "", matches: [], cycle: 0 };
    let listTimer = null;
    let listPreview = null;
    let listPopup = null;
    let delayedHeaderTimer = null;
    let activeCommit = null;
    let queuedTriggered = [];
    let selectionAnchor = null;
    let selectionEnd = null;

    // A stable storage key is required for reliable per-grid persistence. Hosts can
    // disable persistence with persistSettings:false or supply an explicit storageKey.
    const persistenceEnabled = config.persistSettings !== false;
    const storageKey = config.storageKey || (config.id ? "accessible-grid:" + config.id : (config.label ? "accessible-grid:" + config.label : null));
    // Sort state: { key, dir: "asc" | "desc" } or null, plus the sort scope.
    // The original scope is what "reset order" returns to.
    const defaultSortScope = config.sortScope === "grid" ? "grid" : "section";
    let sortState = null;
    let sortScope = defaultSortScope;
    function validSort(x) {
      return !!x && (x.dir === "asc" || x.dir === "desc") &&
        allCols.some(c => c.key === x.key && c.sortable !== false);
    }
    // Filtering and column hiding (on by default; config.filterable: false turns it off).
    // filters: { [columnKey]: { text: string, values: string[] | null } }. Hidden
    // columns are remembered per grid; filters last for the page's life.
    const filterable = config.filterable !== false;
    let filters = {};
    let hiddenCols = new Set();
    // Default is "focus" because it does not depend on live-region delivery at
    // all. Set config.speechMode, or switch at runtime with grid.setSpeechMode()
    // or the Speech output method control in the ? dialog, to compare channels
    // without rebuilding.
    const SPEECH_MODES = ["focus", "insert", "live"];
    const SPEECH_MODE_LABELS = {
      focus:  "Focused cell label. Most reliable; does not use a live region.",
      insert: "New alert each time. Uses a freshly inserted live region node.",
      live:   "Shared live region. The original method."
    };
    let speechMode = SPEECH_MODES.includes(config.speechMode) ? config.speechMode : "focus";
    function loadSettings() {
      if (!persistenceEnabled || !storageKey) return;
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || "null");
        if (!saved || typeof saved !== "object") return;
        Object.keys(opts).forEach(key => { if (typeof saved[key] === "boolean") opts[key] = saved[key]; });
        if (config.sortable) {
          if (saved.sortScope === "grid" || saved.sortScope === "section") sortScope = saved.sortScope;
          if (validSort(saved.sort)) sortState = { key: saved.sort.key, dir: saved.sort.dir };
        }
        if (filterable && Array.isArray(saved.hiddenColumns)) hiddenCols = new Set(saved.hiddenColumns);
        if (config.speechMode == null && SPEECH_MODES.includes(saved.speechMode)) speechMode = saved.speechMode;
      } catch (_) { /* Storage may be unavailable or blocked; defaults remain usable. */ }
    }
    // Merges into what is already stored so one kind of setting (booleans, speech
    // mode, sort) never erases another.
    function writeStored(mutate) {
      if (!persistenceEnabled || !storageKey) return;
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || "{}") || {};
        mutate(saved);
        localStorage.setItem(storageKey, JSON.stringify(saved));
      } catch (_) { /* Persistence is an enhancement, never a runtime dependency. */ }
    }
    function saveSettings() {
      writeStored(saved => {
        Object.keys(opts).forEach(key => { if (typeof opts[key] === "boolean") saved[key] = opts[key]; });
      });
    }
    loadSettings();
    if (config.sortable) {
      // Explicit host values (kept by a host that re-mounts the grid) win over storage.
      if (config.sort && typeof config.sort === "object") {
        sortState = validSort(config.sort) ? { key: config.sort.key, dir: config.sort.dir } : null;
        if (config.sort.scope === "grid" || config.sort.scope === "section") sortScope = config.sort.scope;
      }
    } else {
      sortState = null;
    }
    if (filterable) {
      if (Array.isArray(config.hiddenColumns)) hiddenCols = new Set(config.hiddenColumns);
      hiddenCols = sanitizeHidden(hiddenCols);
      computeVisibleColumns();
      if (config.filters && typeof config.filters === "object") filters = sanitizeFilters(config.filters);
    }

    container.classList.add("agrid-root");
    // Remove only nodes created by an earlier grid instance in this container.
    container.querySelectorAll(":scope > [data-agrid-owned]").forEach(node => node.remove());

    const gridEl = el("div", "agrid", { role: "application", "data-agrid-owned": instanceId });
    if (config.label) {
      gridEl.setAttribute("aria-label", config.label);
    }

    // ---- speech transport -----------------------------------------------
    //
    // This grid speaks through TWO independent mechanisms:
    //
    //   A. The focused cell's aria-label. Used by arrow-key navigation.
    //   B. An off-screen live region. Used by every announce() call: the
    //      Shift+letter column readers, the C/R/E header and row readers,
    //      commit/undo/clipboard/selection feedback.
    //
    // Mechanism B is the fragile one. A live region can go silent in a given
    // browser + screen reader combination while mechanism A keeps working, and
    // when that happens the grid appears "half broken": arrows still speak, but
    // no command that reports without moving focus says anything. Because the
    // two mechanisms are independent, a failure in B is not a keyboard problem
    // even though it presents as "my shortcuts stopped working".
    //
    // So announce() is a switchable transport rather than a single hard-coded
    // technique. Channels:
    //
    //   "focus"  Write the message into the focused cell's aria-label. This
    //            reuses mechanism A, which is the channel already proven to work
    //            whenever arrow navigation speaks. No live region involved.
    //   "insert" Insert a brand-new role="alert" node per message and remove it
    //            shortly after. Chromium is generally more reliable at speaking a
    //            newly inserted alert than a text mutation inside a long-lived one.
    //   "live"   The original two-slot alternating assertive live region.
    //
    // While a focus-channel message is displayed, the focused cell's aria-label
    // holds the message instead of the cell description. Suppress the routine
    // label refreshes so they cannot overwrite speech before it is read.
    let focusSpeechActive = false;
    let focusSpeechToggle = false;

    function setupAnnouncer() {
      if (typeof document === "undefined") return { announce() {}, destroy() {} };
      const host = el("div", null, {
        id: instanceId + "-live-announcer",
        "data-agrid-owned": instanceId
      });
      const slots = [0, 1].map(() => el("div", "agrid-sr", {
        role: "alert",
        "aria-live": "assertive",
        "aria-atomic": "true"
      }));
      slots.forEach(slot => host.appendChild(slot));
      overlayRoot().appendChild(host);
      let nextSlot = 0;

      // Channel "live": alternate two long-lived assertive slots.
      function speakLive(msg) {
        const current = slots[nextSlot];
        const previous = slots[1 - nextSlot];
        previous.textContent = "";
        current.textContent = msg;
        nextSlot = 1 - nextSlot;
      }

      // Channel "insert": a fresh alert node per message, text set BEFORE
      // insertion so the node is already complete when it enters the tree.
      function speakInsert(msg) {
        const node = el("div", "agrid-sr", {
          role: "alert",
          "aria-live": "assertive",
          "aria-atomic": "true"
        });
        node.textContent = msg;
        host.appendChild(node);
        schedule(() => node.remove(), 3000);
      }

      // Channel "focus": put the message in the focused cell's aria-label.
      // The label is NOT restored afterwards on purpose. Restoring would be a
      // second label mutation and would therefore speak a second time. The next
      // focusCell() or paint() rewrites the correct label anyway.
      function speakFocus(msg) {
        const t = cellAt(cur.r, cur.c);
        if (!t) return false;
        // While a popup owned by this grid holds focus the cell is not what the
        // screen reader is reading, so fall back to an alert.
        const ae = typeof document !== "undefined" ? document.activeElement : null;
        if (ae && ae !== t && [listPopup, findPopup].some(p => p && p.host && p.host.contains(ae))) return false;
        // A screen reader only speaks a label that actually changed, so vary an
        // invisible trailing space to guarantee every repeat is distinct.
        focusSpeechToggle = !focusSpeechToggle;
        focusSpeechActive = true;
        t.setAttribute("aria-label", msg + (focusSpeechToggle ? "" : " "));
        return true;
      }

      function announceMessage(msg) {
        if (destroyed || msg == null || msg === "") return;
        const text = String(msg);
        if (speechMode === "focus") {
          if (speakFocus(text)) return;
          speakInsert(text); // no focused cell to speak through
          return;
        }
        if (speechMode === "insert") { speakInsert(text); return; }
        speakLive(text);
      }

      return {
        announce: announceMessage,
        destroy() { host.remove(); }
      };
    }
    const announcer = setupAnnouncer();
    const announce = announcer.announce;

    container.appendChild(gridEl);

    // ---- rendering --------------------------------------------------------
    function buildOptionsPanel() {
      const fs = el("fieldset", "agrid-options");
      const lg = el("legend"); lg.textContent = "Grid options";
      fs.appendChild(lg);
      fs.appendChild(makeToggle("speakRowHeaders",
        "Speak row header when moving up or down"));
      fs.appendChild(makeToggle("speakColHeaders",
        "Speak column header when moving left or right"));
      fs.appendChild(makeToggle("announceTriggeredChanges",
        "Announce triggered changes on edit or enter"));
      return fs;
    }
    function makeToggle(name, labelText) {
      const id = "agrid-opt-" + name + "-" + Math.random().toString(36).slice(2, 7);
      const wrap = el("label", "agrid-toggle", { for: id });
      const cb = el("input", null, { type: "checkbox", id });
      cb.checked = !!opts[name];
      cb.setAttribute("aria-label", labelText);
      cb.title = labelText;
      cb.addEventListener("change", () => setOption(name, cb.checked));
      wrap.appendChild(cb);
      wrap.appendChild(document.createTextNode(" " + labelText));
      return wrap;
    }

    function headerCellLabel(text, r, c, span) {
      const parts = [text || "Header", "column header"];
      if (r === -1 && span === 1 && sortableColumn(c)) {
        if (sortState && sortState.key === cols[c].key) parts.push("sorted " + (sortState.dir === "asc" ? "ascending" : "descending"));
        parts.push("press Enter to sort");
      }
      if (r === -1 && span === 1 && cols[c] && filters[cols[c].key]) parts.push("filtered, " + describeFilter(cols[c].key));
      if (span > 1) parts.push("spans " + span + " columns");
      parts.push("column " + (c + 1) + " of " + NC);
      if (numHeaderRows > 1) {
        const tier = numHeaderRows + r + 1;
        parts.push("header tier " + tier + " of " + numHeaderRows);
      }
      return parts.join(", ");
    }

    function render() {
      closeListPopup(false);
      gridEl.classList.toggle("agrid-use-distinct-headers", !!opts.distinctHeaderColors);
      gridEl.classList.toggle("agrid-use-alternate-rows", !!opts.alternateRows);
      gridEl.classList.toggle("agrid-use-alternate-columns", !!opts.alternateColumns);
      gridEl.replaceChildren();

      headerRows.forEach((hRow, hIndex) => {
        const rowIdx = -(numHeaderRows - hIndex);
        const head = el("div", "agrid-row agrid-head" + (opts.distinctHeaderColors ? " agrid-distinct-head" : ""));
        let colOffset = 0;
        hRow.forEach(hCell => {
          const span = hCell.span || 1;
          const h = el("div", "agrid-cell agrid-h", {
            role: "columnheader",
            "data-row": String(rowIdx),
            "data-col": String(colOffset)
          });
          if (span === 1 && cols[colOffset]) {
            h.style.flex = cols[colOffset].width;
          } else {
            h.style.flex = span + " " + span + " 0";
          }
          const text = hCell.header || hCell.label || "";
          h.textContent = text;
          h.title = text;
          h.tabIndex = (cur.r === rowIdx && cur.c === colOffset) ? 0 : -1;
          h.setAttribute("aria-label", headerCellLabel(text, rowIdx, colOffset, span));
          const clickCol = colOffset;
          const canSort = rowIdx === -1 && span === 1 && sortableColumn(colOffset);
          if (canSort) {
            const sorted = sortState && sortState.key === cols[colOffset].key ? sortState.dir : null;
            h.classList.add("agrid-sortable");
            h.setAttribute("aria-sort", sorted ? (sorted === "asc" ? "ascending" : "descending") : "none");
            if (sorted) {
              const mark = el("span", "agrid-sort-mark", { "aria-hidden": "true" });
              mark.textContent = sorted === "asc" ? " \u25B2" : " \u25BC";
              h.appendChild(mark);
            }
          }
          if (rowIdx === -1 && span === 1 && cols[colOffset] && filters[cols[colOffset].key]) {
            h.classList.add("agrid-filtered");
            const mark = el("span", "agrid-filter-mark", { "aria-hidden": "true" });
            mark.textContent = " \u25BD";
            h.appendChild(mark);
          }
          h.addEventListener("click", () => { focusCell(rowIdx, clickCol); if (canSort) cycleSort(clickCol); });
          head.appendChild(h);
          colOffset += span;
        });
        gridEl.appendChild(head);
      });

      const rows = NR();
      for (let r = 0; r < rows; r++) {
        const row = el("div", "agrid-row" + (opts.alternateRows && r % 2 ? " agrid-row-alt" : "") + (r > 0 && isSectionStart(r) ? " agrid-section-start" : ""));
        cols.forEach((c, i) => {
          const isRowHeader = (i === rowHeaderCol || c.isHeader);
          const cell = el("div", "agrid-cell" + (c.editable ? "" : " agrid-ro") + (isRowHeader ? " agrid-row-header" : "") + (opts.alternateColumns && i % 2 ? " agrid-col-alt" : ""));
          if (isRowHeader) cell.setAttribute("role", "rowheader");
          cell.style.flex = c.width;
          cell.dataset.row = r;
          cell.dataset.col = i;
          cell.tabIndex = (r === cur.r && i === cur.c) ? 0 : -1;
          cell.addEventListener("click", () => focusCell(r, i));
          paint(cell, r, i);
          row.appendChild(cell);
        });
        gridEl.appendChild(row);
      }
      cur.r = clamp(cur.r, minRow, Math.max(minRow, rows - 1));
      cur.c = clamp(cur.c, 0, Math.max(0, NC - 1));
      updateToolbar();
    }

    function cellAt(r, c) {
      const match = gridEl.querySelector(
        '.agrid-cell[data-row="' + r + '"][data-col="' + c + '"]');
      if (match) return match;
      if (r < 0) {
        const rowCells = gridEl.querySelectorAll('.agrid-cell[data-row="' + r + '"]');
        let found = null;
        rowCells.forEach(cell => {
          const colIdx = +cell.dataset.col;
          if (colIdx <= c && (!found || colIdx > +found.dataset.col)) {
            found = cell;
          }
        });
        return found;
      }
      return null;
    }

    function paint(cell, r, c) {
      if (!cell || r < 0) return;
      const col = cols[c];
      const val = adapter.getValue(r, col.key);
      cell.classList.remove("agrid-editing");
      cell.replaceChildren();
      const empty = isEmptyValue(val);
      const text = empty
        ? "\u2014"
        : (col.display ? col.display(val) : displayValue(col, val));
      if (empty) {
        const s = el("span", "agrid-empty");
        s.textContent = "\u2014";
        cell.appendChild(s);
      } else {
        cell.textContent = text;
      }
      cell.title = col.header + ": " + (empty ? "empty" : text);
      cell.setAttribute("aria-label", cellLabel(r, c));
      cell.classList.toggle("agrid-has-info", !!moreInfoText(r, c));
      const reason = attentionReason(r, c);
      cell.classList.toggle("agrid-attention", !!reason);
      if (col.type === "list" && col.editable) {
        cell.setAttribute("aria-haspopup", "listbox");
        cell.setAttribute("aria-expanded", listPopup && listPopup.r === r && listPopup.c === c ? "true" : "false");
      } else {
        cell.removeAttribute("aria-haspopup");
        cell.removeAttribute("aria-expanded");
      }
    }

    // visible text: for lists show the option label (short code), else raw value.
    // Multi-select values (arrays) show each label in quotes: "A", "B".
    function displayValue(col, val) {
      if (col.type === "list") {
        if (Array.isArray(val)) return multiValues(val).map(v => "\"" + optionFor(col, v).label + "\"").join(", ");
        const opt = col.list.find(o => o.value === val);
        return opt ? opt.label : val;
      }
      return val;
    }
    // ---- multi-select list cells -----------------------------------------
    // col.multiple is true, or (value, r, getValue) => boolean for per-cell
    // control. A multi-select value is an array of option values kept in list
    // order; "" / null / a single scalar are read as [] / [] / [scalar].
    function isMulti(r, c) {
      const col = cols[c];
      if (!col || col.type !== "list" || !col.multiple || r < 0) return false;
      if (typeof col.multiple !== "function") return true;
      return !!col.multiple(adapter.getValue(r, col.key), r, key => adapter.getValue(r, key));
    }
    function multiValues(val) {
      if (Array.isArray(val)) return val.filter(v => v !== "" && v != null);
      return val === "" || val == null ? [] : [val];
    }
    function sortMulti(col, values) {
      const order = (col.list || []).map(o => o.value);
      const unique = [...new Set(values)];
      return unique.sort((a, b) => {
        const ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
      });
    }
    function optionFor(col, v) {
      return (col.list || []).find(o => o.value === v) || { value: v, label: String(v) };
    }
    function speakList(words) {
      if (words.length <= 1) return words.join("");
      return words.slice(0, -1).join(", ") + " and " + words[words.length - 1];
    }
    function isEmptyValue(val) {
      return val === "" || val == null || (Array.isArray(val) && multiValues(val).length === 0);
    }
    function sameValue(a, b) {
      if (a === b) return true;
      if (isEmptyValue(a) && isEmptyValue(b)) return true;
      if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
      return false;
    }
    // Clipboard form of a multi value: "v1", "v2". Parsing accepts that form
    // or a plain comma list, matching option values or labels.
    function multiToText(val) {
      return multiValues(val).map(v => "\"" + String(v) + "\"").join(", ");
    }
    function parseMulti(col, raw) {
      const tokens = [];
      String(raw).replace(/"([^"]*)"|([^,]+)/g, (_, q, plain) => {
        const t = (q != null ? q : plain).trim();
        if (t) tokens.push(t);
        return "";
      });
      const values = [];
      for (const t of tokens) {
        const opt = (col.list || []).find(o => o.value !== "" &&
          (String(o.value) === t || String(o.label).toLowerCase() === t.toLowerCase()));
        if (!opt) return null;
        values.push(opt.value);
      }
      return sortMulti(col, values);
    }

    function cellLabel(r, c, labelOpt) {
      if (r < 0) {
        const hCell = cellAt(r, c);
        return hCell ? hCell.getAttribute("aria-label") : (cols[c] ? cols[c].header : "Header");
      }
      const col = cols[c];
      const parts = [];
      const newRow = r !== prev.r;
      const newCol = c !== prev.c;
      if (newRow && !(labelOpt && labelOpt.skipSection) && opts.speakSections && sectionsOn()) {
        const label = sectionLabel(r);
        if (label && (prev.r < 0 || prev.r >= NR() || sectionLabel(prev.r) !== label)) parts.push("Section " + label);
      }
      if (newRow && opts.speakRowHeaders && c !== rowHeaderCol) {
        const rh = adapter.getValue(r, rowHeaderKey);
        if (rh) parts.push(rh);
      }
      if (newCol && opts.speakColHeaders) parts.push(col.header);
      parts.push(spoken(r, c));
      if (col.editable) parts.push("editable");
      if (newRow) parts.push("row " + (r + 1) + " of " + NR());
      return parts.join(", ");
    }
    function spoken(r, c) {
      const col = cols[c];
      return spokenFor(col, adapter.getValue(r, col.key));
    }
    function spokenFor(col, val) {
      if (isEmptyValue(val)) return "empty";
      if (col.speak) return col.speak(val);
      if (col.type === "list" && Array.isArray(val)) return speakValues(col, val);
      if (col.type === "list") {
        const opt = col.list.find(o => o.value === val);
        return opt ? optSpeak(opt) : val;
      }
      return val;
    }
    // spoken form of a list option: explicit speak, else its label
    function optSpeak(opt) { return opt.speak || opt.label; }
    function speakValues(col, val) {
      const values = multiValues(val);
      if (!values.length) return "none selected";
      return speakList(values.map(v => optSpeak(optionFor(col, v))));
    }
    // Host-supplied extra detail for one cell. col.moreInfo is either the name
    // of a row field holding the text, or a function (value, r, getValue).
    function moreInfoText(r, c) {
      const col = cols[c];
      if (r < 0 || !col || !col.moreInfo) return "";
      const info = typeof col.moreInfo === "function"
        ? col.moreInfo(adapter.getValue(r, col.key), r, key => adapter.getValue(r, key))
        : adapter.getValue(r, col.moreInfo);
      return info == null ? "" : String(info).trim();
    }

    // ---- sorting ---------------------------------------------------------
    // Opt-in: config.sortable. Activating a column header (click, Enter or Space)
    // cycles ascending, descending, original order. Scope "section" sorts inside
    // each section; "grid" sorts every row together. Editing a cell never
    // re-sorts: rows only move when a sort is applied.
    const collator = typeof Intl !== "undefined" ? new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }) : null;
    function sortableColumn(c) { return !!config.sortable && !!cols[c] && cols[c].sortable !== false; }
    function isBlankKey(k) { return k === "" || k == null || (typeof k === "number" && isNaN(k)); }
    function sortKeyFor(col, i) {
      const get = key => baseAdapter.getValue(i, key);
      const v = get(col.key);
      if (col.sortValue) return col.sortValue(v, i, get);
      if (isEmptyValue(v)) return "";
      return col.type === "list" ? displayValue(col, v) : v;
    }
    function compareKeys(a, b) {
      if (typeof a === "number" && typeof b === "number") return a - b;
      const x = String(a), y = String(b);
      return collator ? collator.compare(x, y) : (x < y ? -1 : x > y ? 1 : 0);
    }
    // Source rows in their new order. Blank values always sort last and ties
    // keep their original order. With `rankIds` (a previous order, by row id)
    // that order is kept instead of re-reading values, so a host that rebuilds
    // the grid after an edit does not see rows jump.
    function buildOrder(state, scope, rankIds) {
      const n = baseAdapter.getRowCount();
      const col = allCols.find(x => x.key === state.key);
      const sign = state.dir === "desc" ? -1 : 1;
      const rank = rankIds && config.rowIdKey ? new Map(rankIds.map((id, i) => [id, i])) : null;
      let group = 0, lastLabel = null;
      const items = [];
      for (let i = 0; i < n; i++) {
        if (scope === "section" && config.section) {
          const label = sectionLabelFrom(i, key => baseAdapter.getValue(i, key));
          if (i > 0 && label !== lastLabel) group++;
          lastLabel = label;
        }
        const id = rank ? baseAdapter.getValue(i, config.rowIdKey) : null;
        items.push({ i, g: group, k: rank ? null : sortKeyFor(col, i), rk: rank && rank.has(id) ? rank.get(id) : Infinity });
      }
      items.sort((a, b) => {
        if (a.g !== b.g) return a.g - b.g;
        if (rank) return a.rk !== b.rk ? (a.rk < b.rk ? -1 : 1) : a.i - b.i;
        const ab = isBlankKey(a.k), bb = isBlankKey(b.k);
        if (ab || bb) return ab && bb ? a.i - b.i : (ab ? 1 : -1);
        return compareKeys(a.k, b.k) * sign || a.i - b.i;
      });
      return items.map(x => x.i);
    }
    // While the settings dialog is open its own status line reports sort
    // changes and focus stays in the dialog.
    let sortDialog = null;
    const say = msg => { if (sortDialog) sortDialog.status.textContent = msg; else announce(msg); };
    function sortScopeText() {
      return hasSections() ? (sortScope === "grid" ? "across the whole grid" : "within sections") : "";
    }
    function sortSummary() {
      if (!sortState) return "Original order";
      const col = allCols.find(x => x.key === sortState.key);
      return "Sorted by " + col.header + ", " + (sortState.dir === "asc" ? "ascending" : "descending") + (hasSections() ? ", " + sortScopeText() : "");
    }
    // Undo/redo entries hold view rows, so they follow their rows to the new
    // order. An entry whose row a filter hid is dropped; returns how many.
    function remapHistory(oldOrder, newOrder) {
      const inverse = newOrder ? new Map(newOrder.map((s, v) => [s, v])) : null;
      let dropped = 0;
      [undoStack, redoStack].forEach(stack => {
        for (let i = stack.length - 1; i >= 0; i--) {
          const entry = stack[i];
          if (entry.r < 0) continue;
          const s = oldOrder && entry.r < oldOrder.length ? oldOrder[entry.r] : entry.r;
          if (!inverse) entry.r = s;
          else if (inverse.has(s)) entry.r = inverse.get(s);
          else { stack.splice(i, 1); dropped++; }
        }
      });
      return dropped;
    }
    function applySort(state, scope, message) {
      const focusSource = cur.r >= 0 ? srcRow(cur.r) : null;
      const oldOrder = order;
      sortState = state;
      sortScope = scope;
      rebuildOrder(null, true);
      remapHistory(oldOrder, order);
      writeStored(saved => { saved.sort = sortState; saved.sortScope = sortScope; });
      clearSelection();
      let r = cur.r;
      if (focusSource != null) r = order ? Math.max(0, order.indexOf(focusSource)) : focusSource;
      render();
      focusCell(r, cur.c, { suppressMovementAnnouncements: true, focus: !sortDialog });
      say(message());
      if (sortDialog) sortDialog.sync();
    }
    function cycleSort(c) {
      if (!sortableColumn(c)) { say(cols[c].header + " cannot be sorted."); return; }
      const key = cols[c].key;
      const dir = !sortState || sortState.key !== key ? "asc" : (sortState.dir === "asc" ? "desc" : null);
      applySort(dir ? { key, dir } : null, sortScope, () => dir ? sortSummary() : "Original order restored.");
    }
    function setSortScope(scope) {
      if (!config.sortable || (scope !== "grid" && scope !== "section")) return false;
      if (!hasSections()) { say("This grid has no sections, so sort scope does not apply."); return false; }
      if (scope === sortScope) return true;
      if (sortState) { applySort(sortState, scope, sortSummary); return true; }
      sortScope = scope;
      writeStored(saved => { saved.sortScope = sortScope; });
      say("Sort scope: " + sortScopeText() + ". It applies the next time you sort."); if (sortDialog) sortDialog.sync();
      return true;
    }
    function toggleSortScope() { return setSortScope(sortScope === "grid" ? "section" : "grid"); }
    function resetSort() {
      if (!config.sortable) return false;
      if (!sortState && sortScope === defaultSortScope) { say("Already in the original order."); return true; }
      applySort(null, defaultSortScope, () => "Order reset. Original row order" + (hasSections() ? " and " + (defaultSortScope === "grid" ? "whole-grid" : "section") + " grouping" : "") + " restored.");
      return true;
    }
    // Builds sortOrder and order. A filter keeps the rows that match plus, when
    // `keepVisible`, the rows already on screen, so an edit or a re-sort never
    // makes a row you were working on vanish. `keepIds` does the same by row id
    // for a host that re-mounts the grid.
    function rebuildOrder(rankIds, keepVisible, keepIds) {
      const n = baseAdapter.getRowCount();
      sortOrder = sortState ? buildOrder(sortState, sortScope, rankIds || null) : null;
      orderCount = n;
      if (!filtersActive()) { order = sortOrder; return; }
      const keep = new Set();
      if (keepVisible) (order || Array.from({ length: n }, (_, i) => i)).forEach(i => keep.add(i));
      if (keepIds && config.rowIdKey) {
        const ids = new Set(keepIds);
        for (let i = 0; i < n; i++) if (ids.has(baseAdapter.getValue(i, config.rowIdKey))) keep.add(i);
      }
      const full = sortOrder || Array.from({ length: n }, (_, i) => i);
      order = full.filter(i => keep.has(i) || rowMatches(i));
    }
    function initSort() {
      if (sortState || filtersActive()) {
        rebuildOrder(Array.isArray(config.sortOrder) ? config.sortOrder : null, false, Array.isArray(config.filterKeep) ? config.filterKeep : null);
      }
    }
    // The host calls refresh() after changing its rows; keep the order valid.
    function ensureOrder() {
      if (!sortState && !filtersActive()) { order = null; sortOrder = null; return; }
      if (!order || orderCount !== baseAdapter.getRowCount()) rebuildOrder(null, false);
    }

    // ---- filtering and hidden columns ---------------------------------------
    // A filter shows only matching rows. It never changes the data or the sort.
    function gridHasFocus() {
      const a = typeof document !== "undefined" ? document.activeElement : null;
      return !!a && (a === gridEl || (!!gridEl.contains && gridEl.contains(a)));
    }
    function filtersActive() { return filterable && Object.keys(filters).length > 0; }
    function sanitizeFilters(input) {
      const out = {};
      Object.keys(input || {}).forEach(key => {
        const col = allCols.find(c => c.key === key);
        const f = input[key];
        if (!col || !f || typeof f !== "object") return;
        const text = typeof f.text === "string" ? f.text.trim() : "";
        const values = col.type === "list" && Array.isArray(f.values) ? f.values.map(String) : null;
        if (text || (values && values.length)) out[key] = { text, values: values && values.length ? values : null };
      });
      return out;
    }
    function filterText(col, val) {
      const shown = col.display ? col.display(val) : displayValue(col, val);
      return (String(shown) + "\n" + String(spokenFor(col, val))).toLowerCase();
    }
    // Does this source row pass every filter?
    function rowMatches(i, only) {
      for (const key of Object.keys(filters)) {
        if (only && key !== only) continue;
        const f = filters[key];
        const col = allCols.find(c => c.key === key);
        if (!col) continue;
        const val = baseAdapter.getValue(i, key);
        if (f.values) {
          const have = col.type === "list" ? multiValues(val).map(String) : [String(val == null ? "" : val)];
          if (!(have.length ? have : [""]).some(v => f.values.includes(v))) return false;
        }
        if (f.text) {
          if (isEmptyValue(val)) return false;
          if (!filterText(col, val).includes(f.text.toLowerCase())) return false;
        }
      }
      return true;
    }
    function filterColumnNames() {
      return Object.keys(filters).map(key => (allCols.find(c => c.key === key) || { header: key }).header);
    }
    function filterSummary() {
      const total = baseAdapter.getRowCount();
      if (!filtersActive()) return total + (total === 1 ? " row" : " rows") + ".";
      const shown = NR();
      const names = speakList(filterColumnNames());
      if (!shown) return "No rows match the filter on " + names + ". " + total + (total === 1 ? " row is" : " rows are") + " hidden.";
      return "Filtered by " + names + ": showing " + shown + " of " + total + (total === 1 ? " row." : " rows.");
    }
    function hiddenSummary() {
      const n = hiddenCols.size;
      return n ? n + (n === 1 ? " column hidden." : " columns hidden.") : "";
    }
    // Changing a filter rebuilds the view from scratch. Focus stays on the same
    // row if it is still shown, else goes to the first row.
    function applyFilters(message, inDialog) {
      const focusSource = cur.r >= 0 ? srcRow(cur.r) : null;
      const oldOrder = order;
      rebuildOrder(null, false);
      const dropped = remapHistory(oldOrder, order);
      clearSelection();
      let r = cur.r;
      if (focusSource != null) { const i = order ? order.indexOf(focusSource) : focusSource; r = i >= 0 ? i : 0; }
      render();
      focusCell(r, cur.c, { suppressMovementAnnouncements: true, focus: !inDialog && gridHasFocus() });
      let text = typeof message === "function" ? message() : message;
      if (dropped) text += " Undo history for " + dropped + (dropped === 1 ? " change to a hidden row was" : " changes to hidden rows were") + " cleared.";
      return text;
    }
    function setFilter(key, spec, inDialog) {
      if (!filterable || !allCols.some(c => c.key === key)) return false;
      const next = Object.assign({}, filters);
      delete next[key];
      const clean = sanitizeFilters({ [key]: spec });
      if (clean[key]) next[key] = clean[key];
      filters = next;
      const text = applyFilters(filterSummary, inDialog);
      if (inDialog) return text;
      announce(text);
      return true;
    }
    function clearFilters(inDialog) {
      if (!filterable) return false;
      if (!filtersActive()) { const t = "No filters are set."; if (inDialog) return t; announce(t); return true; }
      filters = {};
      const text = applyFilters(() => "Filters cleared. Showing all " + baseAdapter.getRowCount() + " rows.", inDialog);
      if (inDialog) return text;
      announce(text);
      return true;
    }
    // Hidden columns: the row header column is always shown, and at least one
    // column must stay visible.
    function canHide(key) {
      const col = allCols.find(c => c.key === key);
      return !!col && key !== rowHeaderKey && !col.isHeader;
    }
    function sanitizeHidden(set) {
      const out = new Set();
      set.forEach(key => { if (canHide(key)) out.add(key); });
      return out;
    }
    // Rebuilds cols, NC, the header rows and the Shift+letter map from allCols.
    function computeVisibleColumns() {
      cols = allCols.filter(c => !hiddenCols.has(c.key));
      NC = cols.length;
      rowHeaderCol = cols.findIndex(c => c.key === rowHeaderKey);
      if (!hiddenCols.size) {
        headerRows = allHeaderRows;
      } else {
        // A header cell spans leaf columns; its span shrinks to the visible ones
        // and the cell disappears when none are left.
        headerRows = allHeaderRows.map(hRow => {
          const out = [];
          let at = 0;
          hRow.forEach(cell => {
            const span = cell.span || 1;
            let visible = 0;
            for (let i = at; i < at + span; i++) if (allCols[i] && !hiddenCols.has(allCols[i].key)) visible++;
            if (visible) out.push(Object.assign({}, cell, { span: visible }));
            at += span;
          });
          return out;
        });
      }
      buildAnnounceMap();
      lastAnnounce = { letter: null, idx: 0 };
    }
    function setHiddenColumns(keys, inDialog, quiet) {
      if (!filterable) return false;
      const next = sanitizeHidden(new Set(keys));
      if (next.size >= allCols.length) return false;
      const sameSet = next.size === hiddenCols.size && [...next].every(k => hiddenCols.has(k));
      if (sameSet) return inDialog ? "" : true;
      // Keep the cursor on the same column, or the nearest one still shown.
      const curKey = cur.c >= 0 && cols[cur.c] ? cols[cur.c].key : null;
      const curAll = curKey == null ? 0 : allCols.findIndex(c => c.key === curKey);
      hiddenCols = next;
      computeVisibleColumns();
      writeStored(saved => { saved.hiddenColumns = [...hiddenCols]; });
      let c = cols.findIndex(x => x.key === curKey);
      if (c < 0) {
        for (let i = curAll + 1; i < allCols.length && c < 0; i++) c = cols.findIndex(x => x.key === allCols[i].key);
        for (let i = curAll - 1; i >= 0 && c < 0; i--) c = cols.findIndex(x => x.key === allCols[i].key);
      }
      clearSelection();
      closeListPopup(false);
      render();
      focusCell(cur.r, Math.max(0, c), { suppressMovementAnnouncements: true, focus: !inDialog && gridHasFocus() });
      const text = hiddenCols.size
        ? hiddenCols.size + (hiddenCols.size === 1 ? " column hidden: " : " columns hidden: ") + speakList(allCols.filter(x => hiddenCols.has(x.key)).map(x => x.header)) + ". " + NC + " shown."
        : "All " + NC + " columns shown.";
      if (inDialog) return text;
      if (!quiet) announce(text);
      return true;
    }

    function describeFilter(key) {
      const f = filters[key];
      const col = allCols.find(c => c.key === key);
      if (!f || !col) return "";
      const parts = [];
      if (f.values) parts.push("only " + speakList(f.values.map(v => v === "" ? "blank" : optionFor(col, v).label)));
      if (f.text) parts.push("contains " + f.text);
      return parts.join(" and ");
    }

    // A status bar above the grid, present only while a filter or a hidden column
    // is active. The controls themselves live in the ? help menu.
    let toolbar = null, toolbarStatus = null, toolbarClear = null;
    function buildToolbar() {
      toolbar = el("div", "agrid-toolbar", { "data-agrid-owned": instanceId, role: "group", "aria-label": (config.label || "Grid") + " view options" });
      toolbarStatus = el("span", "agrid-toolbar-status", { id: instanceId + "-toolbar-status" });
      toolbarClear = el("button", "agrid-toolbar-btn", { type: "button" });
      toolbarClear.textContent = "Clear filters";
      toolbarClear.addEventListener("click", () => { clearFilters(false); });
      toolbar.append(toolbarStatus, toolbarClear);
      container.insertBefore(toolbar, gridEl);
    }
    function removeToolbar() {
      if (toolbar) { toolbar.remove(); toolbar = null; toolbarStatus = null; toolbarClear = null; }
    }
    function updateToolbar() {
      if (!filterable || typeof document === "undefined") return;
      const parts = [];
      if (filtersActive()) parts.push("Filtered by " + speakList(filterColumnNames()) + ": showing " + NR() + " of " + baseAdapter.getRowCount() + " rows.");
      const hidden = hiddenSummary();
      if (hidden) parts.push(hidden);
      if (!parts.length) { removeToolbar(); return; }
      parts.push("Press question mark for the help menu to change this.");
      if (!toolbar) buildToolbar();
      toolbarStatus.textContent = parts.join(" ");
      toolbarClear.hidden = !filtersActive();
    }

    // The filter and column controls, built for the ? help menu. `report` shows
    // a result message; `dispose` cancels any pending typing delay.
    function buildViewControls(report) {
      let timer = null, firstInput = null;

      const filterFs = document.createElement("fieldset");
      headLegend(filterFs, "Filters", 4);
      const syncers = [];
      allCols.forEach((col, ci) => {
        const wrap = el("div", "agrid-filter-row");
        const id = instanceId + "-filter-" + ci;
        const lab = el("label", null, { for: id });
        lab.textContent = col.header + " contains";
        const input = el("input", null, { type: "search", id, autocomplete: "off", spellcheck: "false" });
        input.value = filters[col.key] ? filters[col.key].text : "";
        if (!firstInput) firstInput = input;
        const current = () => filters[col.key] || { text: "", values: null };
        input.addEventListener("input", () => {
          if (timer != null) cancelScheduled(timer);
          timer = schedule(() => { timer = null; report(setFilter(col.key, { text: input.value, values: current().values }, true)); }, 300);
        });
        wrap.append(lab, input);
        if (col.type === "list") {
          const opts = (col.list || []).map(o => ({ value: String(o.value), label: o.label || String(o.value) || "Blank" }));
          if (!opts.some(o => o.value === "")) opts.push({ value: "", label: "Blank" });
          const group = document.createElement("fieldset");
          const gl = document.createElement("legend");
          gl.textContent = col.header + ": show only these values";
          group.appendChild(gl);
          const boxes = opts.map(o => {
            const l = document.createElement("label");
            const cb = el("input", null, { type: "checkbox", value: o.value });
            cb.checked = !!(filters[col.key] && filters[col.key].values && filters[col.key].values.includes(o.value));
            cb.addEventListener("change", () => {
              const picked = boxes.filter(b => b.cb.checked).map(b => b.cb.value);
              report(setFilter(col.key, { text: input.value, values: picked }, true));
            });
            l.append(cb, document.createTextNode(" " + o.label));
            group.appendChild(l);
            return { cb, o };
          });
          wrap.appendChild(group);
          syncers.push(() => boxes.forEach(b => { b.cb.checked = !!(filters[col.key] && filters[col.key].values && filters[col.key].values.includes(b.o.value)); }));
        }
        syncers.push(() => { input.value = filters[col.key] ? filters[col.key].text : ""; });
        filterFs.appendChild(wrap);
      });
      const clear = el("button", null, { type: "button" });
      clear.textContent = "Clear all filters";
      clear.addEventListener("click", () => { report(clearFilters(true)); syncers.forEach(f => f()); });
      filterFs.appendChild(clear);

      const colFs = document.createElement("fieldset");
      headLegend(colFs, "Columns shown", 4);
      const colBoxes = allCols.map(col => {
        const l = document.createElement("label");
        const cb = el("input", null, { type: "checkbox" });
        cb.checked = !hiddenCols.has(col.key);
        const locked = !canHide(col.key);
        if (locked) cb.disabled = true;
        cb.addEventListener("change", () => {
          const next = new Set(hiddenCols);
          if (cb.checked) next.delete(col.key); else next.add(col.key);
          const result = setHiddenColumns(next, true);
          if (result === false) { cb.checked = true; report("At least one column must stay shown."); return; }
          report(result);
        });
        l.append(cb, document.createTextNode(" " + col.header + (locked ? " (always shown)" : "")));
        colFs.appendChild(l);
        return { cb, col };
      });
      const showAll = el("button", null, { type: "button" });
      showAll.textContent = "Show all columns";
      showAll.addEventListener("click", () => {
        report(setHiddenColumns([], true) || "All " + NC + " columns shown.");
        colBoxes.forEach(b => { b.cb.checked = true; });
      });
      colFs.appendChild(showAll);

      const intro = document.createElement("p");
      intro.textContent = "Filters hide rows that do not match and never change your data. Typing filters as you go. A row you edit stays in view until you change a filter. Hidden columns are remembered.";
      return {
        nodes: [intro, filterFs, colFs],
        firstInput,
        dispose() { if (timer != null) { cancelScheduled(timer); timer = null; } }
      };
    }

    // ---- sections ------------------------------------------------------
    // config.section: a row field name, or (r, getValue) => label. Consecutive
    // rows with the same label form one section.
    function hasSections() { return !!config.section; }
    // Sections are off while a sort runs across the whole grid, because rows
    // from different sections are then interleaved.
    function sectionsOn() { return hasSections() && !(sortState && sortScope === "grid"); }
    function sectionLabelFrom(r, get) {
      const v = typeof config.section === "function" ? config.section(r, get) : get(config.section);
      return v == null ? "" : String(v).trim();
    }
    function sectionLabel(r) {
      if (!config.section || r < 0 || r >= NR()) return "";
      return sectionLabelFrom(srcRow(r), key => adapter.getValue(r, key));
    }
    function isSectionStart(r) {
      if (!sectionsOn() || r < 0 || r >= NR()) return false;
      return r === 0 || sectionLabel(r) !== sectionLabel(r - 1);
    }
    function sectionSize(start) {
      let end = start + 1;
      while (end < NR() && !isSectionStart(end)) end++;
      return end - start;
    }
    function jumpSection(dir) {
      if (!hasSections()) { announce("This grid has no sections."); return; }
      if (!sectionsOn()) { announce("Sections are off while the grid is sorted across the whole grid."); return; }
      const from = Math.max(0, cur.r);
      let target = -1;
      if (dir > 0) {
        for (let r = from + 1; r < NR(); r++) if (isSectionStart(r)) { target = r; break; }
      } else {
        for (let r = from - 1; r >= 0; r--) if (isSectionStart(r)) { target = r; break; }
      }
      if (target < 0) { announce(dir > 0 ? "No next section." : "No previous section."); return; }
      const label = sectionLabel(target) || "Untitled";
      const n = sectionSize(target);
      const c = Math.max(0, cur.c);
      focusCell(target, c, { labelPrefix: "Section " + label + ", " + n + (n === 1 ? " row" : " rows"), skipSection: true });
    }

    // ---- cells needing attention ---------------------------------------
    // Column or grid `needsAttention(value, r, getValue, key)` returns false,
    // true, or a reason string. Default: an editable cell that is empty.
    // Returns null (no), "" (yes, no reason), or the reason.
    function attentionReason(r, c) {
      const col = cols[c];
      if (!col || r < 0 || r >= NR()) return null;
      const value = adapter.getValue(r, col.key);
      const fn = col.needsAttention != null ? col.needsAttention : config.needsAttention;
      if (fn === false) return null;
      if (typeof fn === "function") {
        const res = fn(value, r, key => adapter.getValue(r, key), col.key);
        if (!res) return null;
        return res === true ? "" : String(res).trim();
      }
      if (fn === true) return "";
      return col.editable && isEmptyValue(value) ? "" : null;
    }
    function needsAttention(r, c) { return attentionReason(r, c) !== null; }
    function jumpAttention(dir) {
      const n = NR();
      if (!n) { announce("No rows."); return; }
      const c0 = Math.max(0, cur.c), r0 = Math.max(0, cur.r);
      let target = null, scope = "column";
      for (let step = 1; step <= n; step++) {
        const r = ((r0 + dir * step) % n + n) % n;
        if (needsAttention(r, c0)) { target = { r, c: c0 }; break; }
      }
      if (!target) {
        scope = "grid";
        const total = n * NC, start = r0 * NC + c0;
        for (let step = 1; step <= total; step++) {
          const i = ((start + dir * step) % total + total) % total;
          const r = Math.floor(i / NC), c = i % NC;
          if (needsAttention(r, c)) { target = { r, c }; break; }
        }
      }
      if (!target) { announce("Nothing needs attention."); return; }
      if (target.r === r0 && target.c === c0 && !(cur.r < 0)) {
        announce("Only this cell needs attention.");
        return;
      }
      let count = 0, index = 0;
      if (scope === "column") {
        for (let r = 0; r < n; r++) if (needsAttention(r, target.c)) { count++; if (r === target.r) index = count; }
      } else {
        for (let r = 0; r < n; r++) for (let c = 0; c < NC; c++) if (needsAttention(r, c)) {
          count++; if (r === target.r && c === target.c) index = count;
        }
      }
      const reason = attentionReason(target.r, target.c);
      const suffix = sentences([reason, index + " of " + count + " needing attention in this " + scope]);
      focusCell(target.r, target.c, { labelSuffix: suffix });
    }

    // ---- where am I -------------------------------------------------------
    function announcePosition() {
      const r = cur.r, c = Math.max(0, cur.c), col = cols[c];
      if (r < 0) { announce("Header row, column " + (c + 1) + " of " + NC + ", " + (col ? col.header : "")); return; }
      const parts = ["Row " + (r + 1) + " of " + NR() + ", column " + (c + 1) + " of " + NC];
      if (hasSections()) {
        const label = sectionLabel(r);
        if (label) parts.push("section " + label);
      }
      const rh = adapter.getValue(r, rowHeaderKey);
      if (rh && c !== rowHeaderCol) parts.push(rh);
      parts.push(col.header + ", " + spoken(r, c));
      parts.push(col.editable ? "editable" : "read only");
      const reason = attentionReason(r, c);
      if (reason !== null) parts.push(reason ? "needs attention: " + reason : "needs attention");
      if (moreInfoText(r, c)) parts.push("has more info");
      const sel = selectedCoordinates().length;
      if (sel > 1) parts.push(sel + " cells selected");
      announce(sentences(parts) + ".");
    }

    // ---- find -------------------------------------------------------------
    function cellMatches(r, c, q) {
      const col = cols[c];
      const value = adapter.getValue(r, col.key);
      if (isEmptyValue(value)) return false;
      const shown = col.display ? col.display(value) : displayValue(col, value);
      return (String(shown) + "\n" + String(spoken(r, c))).toLowerCase().includes(q);
    }
    function findMatches(query) {
      const q = String(query || "").trim().toLowerCase();
      const out = [];
      if (!q) return out;
      for (let r = 0; r < NR(); r++) for (let c = 0; c < NC; c++) if (cellMatches(r, c, q)) out.push({ r, c });
      return out;
    }
    function findStep(query, dir) {
      const matches = findMatches(query);
      if (!String(query || "").trim()) { announce("Nothing to find. Press Control Shift F to search."); return false; }
      if (!matches.length) { announce("No matches for " + query + "."); return false; }
      const here = Math.max(0, cur.r) * NC + Math.max(0, cur.c);
      let idx;
      if (dir > 0) {
        idx = matches.findIndex(m => m.r * NC + m.c > here);
        if (idx < 0) idx = 0;
      } else {
        idx = -1;
        for (let i = matches.length - 1; i >= 0; i--) if (matches[i].r * NC + matches[i].c < here) { idx = i; break; }
        if (idx < 0) idx = matches.length - 1;
      }
      const m = matches[idx];
      if (matches.length === 1 && m.r === cur.r && m.c === cur.c) {
        announce("Only match. " + cellLabel(m.r, m.c));
        return true;
      }
      focusCell(m.r, m.c, { labelSuffix: "match " + (idx + 1) + " of " + matches.length });
      return true;
    }
    function closeFindPopup(restoreFocus) {
      if (!findPopup) return;
      const popup = findPopup;
      findPopup = null;
      popup.host.remove();
      if (restoreFocus && !destroyed) {
        const cell = cellAt(cur.r, cur.c);
        if (cell) { cell.tabIndex = 0; cell.focus(); }
      }
    }
    function openFindPopup() {
      closeListPopup(false);
      closeFindPopup(false);
      const host = el("div", "agrid-find-popup", { "data-agrid-owner": instanceId, role: "search" });
      const input = el("input", "agrid-find-input", {
        type: "search",
        "aria-label": "Find in " + (config.label || "grid") + ". Enter for next match, Shift Enter for previous, Escape to close.",
        autocomplete: "off",
        spellcheck: "false"
      });
      input.value = lastFindQuery;
      host.appendChild(input);
      input.addEventListener("input", () => {
        lastFindQuery = input.value;
        if (!input.value.trim()) return;
        const n = findMatches(input.value).length;
        announce(n ? n + (n === 1 ? " match." : " matches.") : "No matches.");
      });
      host.addEventListener("focusout", event => {
        const next = event.relatedTarget;
        if (next && typeof host.contains === "function" && host.contains(next)) return;
        if (findPopup && findPopup.host === host) closeFindPopup(false);
      });
      host.addEventListener("keydown", event => {
        if (event.key === "Enter") {
          event.preventDefault();
          lastFindQuery = input.value;
          const q = input.value;
          if (!findMatches(q).length) { announce(q.trim() ? "No matches for " + q + "." : "Type something to find."); event.stopPropagation(); return; }
          closeFindPopup(false);
          findStep(q, event.shiftKey ? -1 : 1);
        } else if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          closeFindPopup(true);
        }
        event.stopPropagation();
      });
      overlayRoot().appendChild(host);
      const cell = cellAt(cur.r, cur.c);
      if (cell && typeof cell.getBoundingClientRect === "function") {
        const rect = gridEl.getBoundingClientRect ? gridEl.getBoundingClientRect() : cell.getBoundingClientRect();
        host.style.left = Math.max(0, rect.left) + "px";
        host.style.top = Math.max(0, rect.top) + "px";
      }
      findPopup = { host, input };
      input.focus();
      if (typeof input.select === "function") input.select();
    }

    // ---- rectangular selection ----------------------------------------------
    function selectedBounds() {
      if (!selectionAnchor || !selectionEnd) return null;
      return { r1: Math.min(selectionAnchor.r, selectionEnd.r), r2: Math.max(selectionAnchor.r, selectionEnd.r), c1: Math.min(selectionAnchor.c, selectionEnd.c), c2: Math.max(selectionAnchor.c, selectionEnd.c) };
    }
    function selectedCoordinates() {
      const b = selectedBounds();
      if (!b) return [];
      const result = [];
      for (let r=b.r1;r<=b.r2;r+=1) for (let c=b.c1;c<=b.c2;c+=1) if (r>=0) result.push({r,c,key:cols[c].key,col:cols[c]});
      return result;
    }
    function paintSelection() {
      const b=selectedBounds();
      gridEl.querySelectorAll(".agrid-cell[data-row]").forEach(cell => {
        const r=+cell.dataset.row,c=+cell.dataset.col;
        const selected=!!b && r>=0 && r>=b.r1 && r<=b.r2 && c>=b.c1 && c<=b.c2;
        cell.classList.toggle("agrid-selected",selected);
      });
    }
    function clearSelection() { selectionAnchor=null; selectionEnd=null; paintSelection(); }
    function extendSelection(r,c) {
      if (r<0) return;
      if (!selectionAnchor) selectionAnchor={r:cur.r,c:cur.c};
      selectionEnd={r,c}; paintSelection();
      announce(selectedCoordinates().length + " cells selected");
    }
    function selectionTargetsForColumn(c) {
      const selected=selectedCoordinates();
      if (selected.length<=1) return [{r:cur.r,c}];
      return selected.filter(x => x.c===c && x.col.type==="list" && x.col.editable).map(x=>({r:x.r,c:x.c}));
    }

    // ---- focus ------------------------------------------------------------
    function focusCell(r, c, opt) {
      if (destroyed) return;
      closeListPopup(false);
      closeFindPopup(false);
      resetListSession();
      const rows = NR();
      r = clamp(r, minRow, Math.max(minRow, rows - 1));
      c = clamp(c, 0, NC - 1);
      const oldPosition = { r: cur.r, c: cur.c };
      if (focusSpeechActive && oldPosition.r >= 0 &&
          (oldPosition.r !== r || oldPosition.c !== c)) {
        const oldCell = cellAt(oldPosition.r, oldPosition.c);
        if (oldCell) {
          const oldCol = cols[oldPosition.c];
          oldCell.setAttribute("aria-label",
            spoken(oldPosition.r, oldPosition.c) + (oldCol.editable ? ", editable" : ""));
        }
      }
      prev = { r: cur.r, c: cur.c };
      cur = { r, c };
      // Moving focus supersedes any focus-channel message still in the old label.
      focusSpeechActive = false;
      if (!(opt && opt.preserveSelection)) clearSelection();
      gridEl.querySelectorAll(".agrid-cell[data-row]").forEach(x => x.tabIndex = -1);
      const t = cellAt(r, c);
      if (!t) return;
      if (delayedHeaderTimer) { cancelScheduled(delayedHeaderTimer); delayedHeaderTimer = null; }
      if (r >= 0) {
        // A caller-supplied label (e.g. the Shift+Arrow selection message) must win,
        // otherwise the message it built is computed and then silently discarded.
        let nextLabel = (opt && opt.ariaLabel) ? opt.ariaLabel : cellLabel(r, c, opt);
        if (opt && opt.labelPrefix) nextLabel = opt.labelPrefix + ", " + nextLabel;
        if (opt && opt.labelSuffix) nextLabel = sentences([nextLabel, opt.labelSuffix]);
        if (t.getAttribute("aria-label") !== nextLabel) t.setAttribute("aria-label", nextLabel);
      }
      t.tabIndex = 0;
      if (!opt || opt.focus !== false) t.focus();
      // The delayed header is only a fallback for when the immediate header is
      // off. With both on, the late "X, column" rewrote the label mid-read and
      // interrupted the cell content with a second copy of the header.
      if (r >= 0 && prev.c !== c && opts.delayedColumnHeaders && !opts.speakColHeaders && !(opt && opt.suppressMovementAnnouncements)) {
        delayedHeaderTimer = schedule(() => {
          if (cur.r === r && cur.c === c) announce(cols[c].header + ", column");
          delayedHeaderTimer = null;
        }, delayedColumnHeaderDelay);
      }
      if (r >= 0 && prev.r !== -1 && opts.speakEntireRowOnMove && r !== prev.r && !(opt && opt.suppressMovementAnnouncements)) schedule(() => announceEntireRow(r, c), 30);
    }

    // ---- undo -------------------------------------------------------------
    function pushUndo(entry) {
      undoStack.push(entry);
      while (undoStack.length > undoDepth) undoStack.shift();
      redoStack.length = 0;
    }
    // Undo and redo write the value, then run the column's onCommit hook with
    // trigger "undo" / "redo" so a host that persists in onCommit saves it too.
    function replay(entry, value, other, label) {
      // A change to a column since hidden brings it back so the result is visible.
      if (hiddenCols.has(entry.key)) setHiddenColumns([...hiddenCols].filter(k => k !== entry.key), false, true);
      const c = cols.findIndex(x => x.key === entry.key);
      if (c >= 0 && entry.r === -1 && entry.id != null) {
        // The row is no longer in the grid (the host moved it elsewhere), so the
        // host replays the change and brings it back.
        return !!config.onAbsentReplay && config.onAbsentReplay({
          id: entry.id, key: entry.key, value, other, direction: label.toLowerCase()
        }) !== false;
      }
      if (c < 0 || entry.r < 0 || entry.r >= NR()) return false;
      adapter.setValue(entry.r, entry.key, value);
      if (config.onChange) config.onChange(entry.r, entry.key, value, other, srcRow(entry.r));
      focusCell(entry.r, c, { focus: true });
      paint(cellAt(entry.r, c), entry.r, c);
      replaying = true;
      try { runCommitHook(entry.r, c, label.toLowerCase()); } finally { replaying = false; }
      if (!destroyed) announce(label + ". " + cols[c].header + ", " + (isEmptyValue(value) ? "cleared" : spoken(entry.r, c)));
      return true;
    }
    function undo() {
      const e = undoStack.pop();
      if (!e) { announce("Nothing to undo."); return; }
      redoStack.push(e);
      if (!replay(e, e.oldValue, e.newValue, "Undo") && e.r === -1) {
        redoStack.pop(); undoStack.push(e);
        announce("Could not undo: that row is no longer in this grid.");
      }
    }
    function redo() {
      const e = redoStack.pop();
      if (!e) { announce("Nothing to redo."); return; }
      undoStack.push(e);
      while (undoStack.length > undoDepth) undoStack.shift();
      if (!replay(e, e.newValue, e.oldValue, "Redo") && e.r === -1) {
        undoStack.pop(); redoStack.push(e);
        announce("Could not redo: that row is no longer in this grid.");
      }
    }
    function commit(r, key, newValue) {
      if (r < 0) return false;
      const oldValue = adapter.getValue(r, key);
      if (sameValue(oldValue, newValue)) return false;
      if (Array.isArray(newValue)) newValue = newValue.slice();
      if (!replaying) pushUndo({ r, key, oldValue, newValue });
      adapter.setValue(r, key, newValue);
      if (config.onChange) config.onChange(r, key, newValue, oldValue, srcRow(r));
      return true;
    }

    // `changed` is false when the hook runs without the cell's value changing
    // (Enter on a cell that was only visited), so hosts can skip re-applying.
    function runCommitHook(r, c, trigger, changed = true) {
      const col = cols[c];
      const hook = col.onCommit || config.onCommit;
      if (!hook) return true;
      // Remembered so a host that re-renders (and destroys this grid) from
      // inside the hook can ask getFocusedCell() where focus should land.
      activeCommit = { r, c, trigger };
      try {
        const result = hook(makeCommitCtx(r, c, trigger, changed));
        return result !== false;
      } finally {
        activeCommit = null;
      }
    }
    function makeCommitCtx(r, c, trigger, changed = true) {
      return {
        r, c, trigger, changed,
        sourceRow: srcRow(r),
        col: cols[c],
        value: adapter.getValue(r, cols[c].key),
        getValue: (key) => adapter.getValue(r, key || cols[c].key),
        setValue: (value, key) => {
          const k = key || cols[c].key;
          const ci = cols.findIndex(x => x.key === k);
          // A hidden column still takes the value; it just has no cell to repaint.
          if (ci < 0) return allCols.some(x => x.key === k) && commit(r, k, value);
          if (commit(r, k, value)) {
            paint(cellAt(r, ci), r, ci);
            if (opts.announceTriggeredChanges && ci !== c) {
              queuedTriggered.push(cols[ci].header + ", " + spoken(r, ci));
            }
            return true;
          }
          return false;
        },
        announce
      };
    }

    // resolve effective move-on-select for a column
    function movesOnSelect(col) {
      return col.moveOnSelect != null ? col.moveOnSelect : moveOnSelectDefault;
    }

    function toggleMovementSpeech(name,label) { setOption(name,!opts[name], true); announce(label+" "+(opts[name]?"on":"off")); }

    function settingDefinitions() {
      const built=[
        {key:"speakRowHeaders",label:"Read row headers when moving vertically"},
        {key:"speakColHeaders",label:"Read column headers immediately when moving horizontally"},
        {key:"delayedColumnHeaders",label:"Read the column header later after cell content (only when immediate header reading is off)"},
        {key:"speakEntireRowOnMove",label:"Read the entire row when moving vertically"},
        {key:"announceTriggeredChanges",label:"Announce updates triggered by a commit"},
        {key:"distinctHeaderColors",label:"Use different colours for row and column headers"},
        {key:"speakSections",label:"Read the section name when moving into a new section (Alt plus L and the section jump keys always read it)"},
        {key:"alternateRows",label:"Shade alternate rows"},
        {key:"alternateColumns",label:"Shade alternate columns"}
      ];
      return built.concat((config.settings || []).map((x,i)=>Object.assign({key:x.key || "pageSetting"+i},x)));
    }
    function readSetting(def) { return def.get ? !!def.get() : (def.key in opts ? !!opts[def.key] : !!def.value); }
    function writeSetting(def,value) {
      if (def.set) def.set(value); else if (def.onChange) def.onChange(value); else setOption(def.key,value,true);
      if (!(def.key in opts)) def.value=value;
      saveSettings();
      if (["distinctHeaderColors","alternateRows","alternateColumns"].includes(def.key)) { const keep={r:cur.r,c:cur.c}; render(); focusCell(keep.r,keep.c); }
    }
    function setSpeechMode(mode) {
      if (!SPEECH_MODES.includes(mode)) return false;
      speechMode = mode;
      focusSpeechActive = false;
      try {
        if (persistenceEnabled && storageKey) {
          const saved = JSON.parse(localStorage.getItem(storageKey) || "{}") || {};
          saved.speechMode = mode;
          localStorage.setItem(storageKey, JSON.stringify(saved));
        }
      } catch (_) { /* persistence is an enhancement, never a dependency */ }
      // Announce through the newly selected channel so the choice is self-testing:
      // if you do not hear this, that channel does not work in your browser.
      schedule(() => announce("Speech output method: " + SPEECH_MODE_LABELS[mode]), 50);
      return true;
    }

    function buildSpeechModeControl() {
      const fs = document.createElement("fieldset");
      headLegend(fs, "Speech output method", 3);
      const hint = document.createElement("p");
      hint.textContent = "If arrow keys speak but the reading shortcuts are silent, "
        + "try another method. Each choice announces itself so you can hear whether it works.";
      fs.appendChild(hint);
      const groupName = instanceId + "-speech-mode";
      SPEECH_MODES.forEach(mode => {
        const lab = document.createElement("label");
        const rb = el("input", null, { type: "radio", name: groupName, value: mode });
        rb.checked = (speechMode === mode);
        rb.addEventListener("change", () => { if (rb.checked) setSpeechMode(mode); });
        lab.append(rb, document.createTextNode(" " + SPEECH_MODE_LABELS[mode]));
        fs.appendChild(lab);
      });
      return fs;
    }

    function buildSortControl() {
      const fs = document.createElement("fieldset");
      headLegend(fs, "Sorting", 3);
      const status = el("p", null, { role: "status" });
      const radios = [];
      if (hasSections()) {
        const groupName = instanceId + "-sort-scope";
        [["section", "Sort within sections"], ["grid", "Sort the whole grid"]].forEach(([value, text]) => {
          const lab = document.createElement("label");
          const rb = el("input", null, { type: "radio", name: groupName, value });
          rb.addEventListener("change", () => { if (rb.checked) setSortScope(value); });
          radios.push([rb, value]);
          lab.append(rb, document.createTextNode(" " + text));
          fs.appendChild(lab);
        });
      }
      const reset = el("button", null, { type: "button" });
      reset.textContent = "Reset order and grouping";
      reset.addEventListener("click", () => resetSort());
      const sync = () => {
        radios.forEach(([rb, value]) => { rb.checked = sortScope === value; });
      };
      sync();
      sortDialog = { status, sync };
      status.textContent = sortSummary() + ".";
      fs.append(status, reset);
      return fs;
    }

    // Shortcut help, grouped so each kind of command has its own heading and list.
    // Alt, Option and Control plus Shift are interchangeable, so only Alt is named.
    function shortcutSections() {
      const sections = [
        { heading: "Moving around", items: [
          "Arrow keys: move one cell.",
          "Home and End: first or last cell in the row.",
          "Command or Control plus Left or Right Arrow: first or last cell in the row.",
          "Command or Control plus Up or Down Arrow: first or last cell in the column.",
          "Page Up and Page Down: move " + pageSize + " rows."
        ] },
        { heading: "Jumping and finding", items: [
          "Alt plus N or P: jump to the next or previous cell that needs attention, in this column first, then anywhere in the grid.",
          "Alt plus Right or Left bracket: jump to the next or previous section, when the grid has sections.",
          "Alt plus F: find text in the grid. Enter goes to the next match, Shift plus Enter to the previous.",
          "Alt plus G: find the next match again. Alt plus Shift plus G finds the previous one."
        ] },
        { heading: "Editing", items: [
          "Enter: edit, confirm, or move down.",
          "Delete or Backspace: clear an editable cell.",
          "Alt plus Down Arrow on an editable list cell: open all possible values. Type to filter the list; Up and Down navigate; Enter selects; Escape closes.",
          "Command or Control plus Z: undo.",
          "Command plus Shift plus Z, or Control plus Y: redo."
        ] },
        { heading: "Selecting, copying and pasting", items: [
          "Shift plus Arrow keys: extend a rectangular selection. Escape clears it. Quick-set values and page commands apply to the applicable selected cells.",
          "Command or Control plus C: copy the selected rectangle as tab-separated text.",
          "Command or Control plus V: paste tab-separated rows and columns starting at the selection's top-left cell or the focused cell."
        ] },
        { heading: "Reading and speech", items: [
          "Alt plus L: where am I. Reads the row, column, section, value and status.",
          "Alt plus C, R, or E: hear the column header, row header, or entire row.",
          "Alt plus S: hear more info about the focused cell, when the grid provides it. Cells with more info show a small corner marker.",
          "Alt plus Shift plus C, or Control plus Shift plus 1: toggle immediate column-header reading.",
          "Alt plus Shift plus D, or Control plus Shift plus 2: toggle delayed column-header reading.",
          "Alt plus Shift plus R, or Control plus Shift plus 3: toggle row-header reading.",
          "Alt plus Shift plus E, or Control plus Shift plus 4: toggle entire-row reading.",
          "The Settings checkboxes in this menu change the same options and are always available."
        ] }
      ];
      Object.keys(announceMap).sort().forEach(letter => {
        const names = announceMap[letter].map(i => cols[i].header).join(" or ");
        sections[4].items.push("Shift plus " + letter + ": hear " + names + " for the current row" + (announceMap[letter].length > 1 ? "; repeat to cycle" : "") + ".");
      });
      if (config.sortable) {
        const sort = [
          "Enter, Space or a click on a column header: sort by that column. Repeating it cycles ascending, descending, then the original order. Blank cells always sort last, and editing a cell never re-sorts.",
          "Alt plus H: sort by the focused column, from any cell."
        ];
        if (hasSections()) sort.push("Alt plus Y: switch sorting between within sections and across the whole grid. Sections are hidden while the whole grid is sorted.");
        sort.push("Alt plus 0: reset to the original row order" + (hasSections() ? " and grouping." : "."));
        sections.push({ heading: "Sorting", items: sort });
      }
      if (filterable) sections.push({ heading: "Filter and columns", items: [
        "Alt plus T: open this menu at its Filter and columns section. Filter rows by text or by chosen values, and hide or show columns. Filters never change your data, and hidden columns are remembered."
      ] });
      const colItems = [];
      cols.forEach(col => {
        if (col.type === "list" && col.editable) {
          const keys = [...new Set((col.list || []).flatMap(x => x.keys || []))];
          colItems.push(col.header + ": " + (keys.length ? "press " + keys.join(", ") + " to set matching values" : "type the first letters or number of a value to select it") + "." + (col.multiple ? " This column allows several values. Typing sets just one; Alt plus Down Arrow opens a checklist where Space checks, typing filters and Enter checks the match, Enter with no filter saves, and Escape cancels." : ""));
        }
      });
      if (colItems.length) sections.push({ heading: "Quick-set values by column", items: colItems });
      sections.push({ heading: "This menu", items: [
        "Question mark: open this menu.",
        "Escape: close this menu or cancel editing."
      ] });
      return sections;
    }
    // A legend that is also a heading, so a group's name works for both form
    // navigation and heading navigation.
    function headLegend(fieldset, text, level) {
      const lg = document.createElement("legend");
      const h = document.createElement("h" + level);
      h.textContent = text;
      lg.appendChild(h);
      fieldset.appendChild(lg);
    }
    let shortcutsDialog = null;
    function openShortcutsMenu(focusFilters) {
      if(shortcutsDialog || document.getElementById(instanceId + "-shortcuts-dialog")) return;
      const back=el("div","agrid-dialog-backdrop",{"data-agrid-owner":instanceId}), dlg=el("div","agrid-dialog",{id:instanceId + "-shortcuts-dialog",role:"dialog","aria-modal":"true","aria-labelledby":instanceId + "-shortcuts-title"});
      const title=el("h2",null,{id:instanceId + "-shortcuts-title"}); title.textContent="Grid shortcuts and settings";
      const fs=document.createElement("fieldset"); headLegend(fs,"Settings",3);
      settingDefinitions().forEach(def=>{ const lab=document.createElement("label"),cb=el("input",null,{type:"checkbox"}); cb.checked=readSetting(def); cb.addEventListener("change",()=>writeSetting(def,cb.checked)); lab.append(cb,document.createTextNode(" "+def.label)); fs.appendChild(lab); });
      const speechFs=buildSpeechModeControl();
      const sortFs=config.sortable ? buildSortControl() : null;
      let viewBlock=null, viewControls=null;
      if(filterable){
        const viewStatus=el("p",null,{role:"status"});
        viewStatus.textContent=(filtersActive()?filterSummary()+" ":"")+(hiddenSummary()||"");
        viewControls=buildViewControls(text=>{ if(text) viewStatus.textContent=text; });
        const vh=document.createElement("h3"); vh.textContent="Filter and columns";
        viewBlock=el("div",null,{role:"group","aria-labelledby":instanceId+"-view-heading"}); vh.id=instanceId+"-view-heading";
        viewBlock.append(vh,viewStatus,...viewControls.nodes);
      }
      const h=document.createElement("h3"); h.textContent="Keyboard shortcuts";
      const shortcutNodes=[h]; shortcutSections().forEach(sec=>{const sh=document.createElement("h4"); sh.textContent=sec.heading; const list=document.createElement("ul"); sec.items.forEach(text=>{const li=document.createElement("li");li.textContent=text;list.appendChild(li);}); shortcutNodes.push(sh,list);});
      const note=document.createElement("p"); note.textContent="Alt, Option, and Control plus Shift are interchangeable for the letter, number and bracket commands below, which name only Alt. On a Mac with VoiceOver running, use Control plus Shift, because VoiceOver and the system can consume Option combinations. Alt plus Down Arrow, which opens a list, and Alt plus Shift plus G take Alt or Option only.";
      const close=el("button",null,{type:"button"}); close.textContent="Close"; const prior=document.activeElement;
      function dismiss(){document.removeEventListener("keydown",trap,true);sortDialog=null;shortcutsDialog=null;if(viewControls)viewControls.dispose();back.remove();if(prior&&prior.focus&&prior.isConnected!==false)prior.focus();else focusCell(cur.r,cur.c);if(viewBlock)announce(filtersActive()?filterSummary():(hiddenSummary()||"Help menu closed."));}
      function trap(ev) {
        if (ev.key === "Escape") { ev.preventDefault(); dismiss(); return; }
        if (ev.key !== "Tab") return;
        const focusable = [...dlg.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
          .filter(node => !node.disabled && node.getAttribute("aria-hidden") !== "true");
        if (!focusable.length) { ev.preventDefault(); dlg.focus(); return; }
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
      }
      close.addEventListener("click",dismiss); dlg.append(...[title,note,speechFs,sortFs,viewBlock,fs,...shortcutNodes,close].filter(Boolean)); back.appendChild(dlg); overlayRoot().appendChild(back); document.addEventListener("keydown",trap,true); shortcutsDialog={dismiss};
      (focusFilters&&viewControls&&viewControls.firstInput?viewControls.firstInput:close).focus();
    }

    // ---- clipboard ----------------------------------------------------------
    function clipText(v) { return Array.isArray(v) ? multiToText(v) : String(v ?? ""); }
    function clipboardTextForSelection() {
      const b=selectedBounds();
      if (!b) return clipText(adapter.getValue(cur.r,cols[cur.c].key));
      const lines=[];
      for(let r=b.r1;r<=b.r2;r+=1){
        const values=[];
        for(let c=b.c1;c<=b.c2;c+=1) values.push(clipText(adapter.getValue(r,cols[c].key)));
        lines.push(values.join("\t"));
      }
      return lines.join("\n");
    }
    function onCopy(e) {
      if (destroyed || editing || cur.r < 0) return;
      const text = clipboardTextForSelection();
      const selected = selectedCoordinates();
      const count = Math.max(1, selected.length);
      if (!e.clipboardData || typeof e.clipboardData.setData !== "function") return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", text);
      announce(count + (count === 1 ? " item copied" : " items copied"));
    }
    function parseClipboard(text) {
      return String(text).replace(/\r\n?/g,"\n").split("\n").filter((line,index,all)=>!(index===all.length-1 && line==="")).map(line=>line.split("\t"));
    }
    function normalizePastedValue(col,value,r) {
      if (col.type!=="list") return {ok:true,value};
      const raw=String(value).trim();
      const multi=isMulti(r,cols.indexOf(col));
      if(raw==="" && col.allowBlank) return {ok:true,value:multi?[]:""};
      if(multi){ const values=parseMulti(col,raw); return values && (values.length || col.allowBlank) ? {ok:true,value:values} : {ok:false}; }
      const match=(col.list||[]).find(opt=>String(opt.value)===raw || String(opt.label).toLowerCase()===raw.toLowerCase());
      return match ? {ok:true,value:match.value} : {ok:false};
    }
    function pasteText(text) {
      if (destroyed || editing || cur.r < 0) return false;
      const matrix=parseClipboard(text);
      if(!matrix.length) return false;
      const b=selectedBounds();
      const startR=b?b.r1:cur.r,startC=b?b.c1:cur.c;
      let changed=0,skipped=0,lastR=startR,lastC=startC;
      matrix.forEach((values,ri)=>values.forEach((raw,ci)=>{
        const r=startR+ri,c=startC+ci;
        if(r<0 || r>=NR() || c<0 || c>=NC){skipped+=1;return;}
        const col=cols[c];
        if(!col.editable){skipped+=1;return;}
        const normalized=normalizePastedValue(col,raw,r);
        if(!normalized.ok){skipped+=1;return;}
        let value=normalized.value;
        if(col.transform) value=col.transform(value);
        if(col.validate && col.validate(value)!==true){skipped+=1;return;}
        if(commit(r,col.key,value)){paint(cellAt(r,c),r,c);changed+=1;}
        lastR=r;lastC=c;
      }));
      clearSelection();
      focusCell(lastR,lastC);
      announce(changed + (changed===1?" item pasted":" items pasted") + (skipped?". "+skipped+" skipped":""));
      return true;
    }
    function onPaste(e) {
      if (!e.clipboardData || typeof e.clipboardData.getData !== "function") return;
      if (pasteText(e.clipboardData.getData("text/plain"))) e.preventDefault();
    }
    async function pasteFromClipboard() {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
        announce("Paste is unavailable in this browser context.");
        return;
      }
      try {
        const text = await navigator.clipboard.readText();
        if (!pasteText(text)) announce("Nothing to paste.");
      } catch (_) {
        announce("Clipboard access was blocked. Allow clipboard access for this page, then paste again.");
      }
    }
    gridEl.addEventListener("copy",onCopy);
    gridEl.addEventListener("paste",onPaste);

    // ---- keyboard ---------------------------------------------------------
    gridEl.addEventListener("keydown", onKeyDown);

    function onKeyDown(e) {
      const cell = e.target.closest(".agrid-cell[data-row]");
      if (!cell || editing) return;
      const r = +cell.dataset.row;
      const c = +cell.dataset.col;
      // macOS dead-key composition (Option+E etc.) can deliver a keydown whose
      // only job is to open a composition session. Never act on those.
      if (e.isComposing || e.keyCode === 229) return;
      const isHeader = r < 0;
      const col = cols[c];
      const cmd = e.ctrlKey || e.metaKey;

      // ---- the command-layer modifiers ------------------------------------
      // Primary (screen-reader safe): physical Control + Shift + <key>.
      // Fallback (no screen reader): Option/Alt + <key>.
      //
      // Command+Shift+<letter> is deliberately NOT accepted: Chrome on macOS
      // reserves many of those at browser level (Cmd+Shift+C, Cmd+Shift+A,
      // Cmd+Shift+D ...) so they never reach the page, and silently claiming
      // them here would only produce shortcuts that appear to do nothing.
      const isCtrlShift = e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
      const isAlt       = e.altKey && !cmd && !e.shiftKey;
      const isAltShift  = e.altKey && e.shiftKey && !cmd;

      if (cmd && !e.shiftKey && !e.altKey && (e.key === "v" || e.key === "V")) {
        e.preventDefault();
        pasteFromClipboard();
        return;
      }

      // Run the Option / Control+Shift command layer before anything else can
      // claim the combination, and before the header-row early return, so the
      // commands also work while focus is on a column header.
      if (isCtrlShift || isAlt || isAltShift) {
        if (runCommandLayer(e, r, c, col, isAltShift)) return;
      }

      if (e.shiftKey && !e.altKey && ["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const nr=clamp(r+(e.key==="ArrowUp"?-1:e.key==="ArrowDown"?1:0),0,Math.max(0,NR()-1));
        const nc=clamp(c+(e.key==="ArrowLeft"?-1:e.key==="ArrowRight"?1:0),0,NC-1);
        if (!selectionAnchor) selectionAnchor={r:Math.max(0,r),c};
        selectionEnd={r:nr,c:nc};
        const count=selectedCoordinates().length;
        const selectionMessage = spoken(nr,nc) + " selected. " + count + (count===1 ? " item selected" : " items selected");
        focusCell(nr,nc,{preserveSelection:true,suppressMovementAnnouncements:true,ariaLabel:selectionMessage});
        paintSelection();
        // The newly focused cell carries the complete selection announcement. Avoid a
        // second live-region message, which would duplicate speech in combinations that
        // already announce the focused cell's aria-label.
        return;
      }

      if (cmd && e.key === "ArrowLeft") { e.preventDefault(); return focusCell(r, 0); }
      if (cmd && e.key === "ArrowRight") { e.preventDefault(); return focusCell(r, NC - 1); }
      if (cmd && e.key === "ArrowUp") { e.preventDefault(); return focusCell(minRow, c); }
      if (cmd && e.key === "ArrowDown") { e.preventDefault(); return focusCell(NR() - 1, c); }

      if (!e.altKey && !cmd && e.key === "?") { e.preventDefault(); openShortcutsMenu(); return; }

      if (e.key === "Escape" && selectedCoordinates().length > 0) { e.preventDefault(); clearSelection(); announce("Selection cleared"); return; }

      if (!isHeader && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === "ArrowDown") {
        if (col.type === "list" && col.editable) {
          e.preventDefault();
          openListPopup(cell, r, c);
        }
        return;
      }

      switch (e.key) {
        case "ArrowUp": e.preventDefault(); return focusCell(r - 1, c);
        case "ArrowDown": e.preventDefault(); return focusCell(r + 1, c);
        case "ArrowLeft": e.preventDefault(); return focusCell(r, c - 1);
        case "ArrowRight": e.preventDefault(); return focusCell(r, c + 1);
        case "Home": e.preventDefault();
          return cmd ? focusCell(minRow, 0) : focusCell(r, 0);
        case "End": e.preventDefault();
          return cmd ? focusCell(NR() - 1, NC - 1) : focusCell(r, NC - 1);
        case "PageUp": e.preventDefault(); return focusCell(Math.max(0, r - pageSize), c);
        case "PageDown": e.preventDefault(); return focusCell(r + pageSize, c);
      }

      if (isHeader) {
        if ((e.key === "Enter" || e.key === " ") && cell.getAttribute("aria-sort") != null) {
          e.preventDefault();
          cycleSort(c);
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          announce(cell.getAttribute("aria-label") || (col ? col.header : "Header"));
          return;
        }
        if (e.shiftKey && !e.altKey && !cmd) {
          const ch = codeChar(e.code);
          if (ch && announceMap[ch]) {
            e.preventDefault();
            return directAnnounce(ch, Math.max(0, cur.r));
          }
        }
        return;
      }

      if (cmd && !e.altKey && ((e.shiftKey && (e.key === "z" || e.key === "Z" || e.code === "KeyZ")) ||
          (!e.shiftKey && (e.key === "y" || e.key === "Y")))) {
        e.preventDefault(); return redo();
      }
      if (cmd && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
        e.preventDefault(); return undo();
      }

      if (e.shiftKey && !e.altKey && !cmd) {
        const ch = codeChar(e.code);
        if (ch && announceMap[ch]) { e.preventDefault(); return directAnnounce(ch, r); }
      }

      if (e.key === "Enter") {
        if (col.type === "text" && col.editable) {
          e.preventDefault(); return editText(cell, r, c, null);
        }
        if (col.type === "list" && col.editable) {
          // Enter confirms any pending preview and ALWAYS advances to the row
          // below (explicit "next"), regardless of moveOnSelect.
          e.preventDefault();
          let changed = false;
          if (listBuf.key === col.key + ":" + r && listBuf.matches.length) {
            const opt = listBuf.matches[listBuf.cycle] || listBuf.matches[0];
            changed = commit(r, col.key, quickValue(r, c, opt));
            paint(cell, r, c);
            listPreview = null;
          }
          queuedTriggered = [];
          const proceed = runCommitHook(r, c, "enter", changed);
          const current = spoken(r, c);
          announce([(col ? col.header + ", " : "") + current].concat(queuedTriggered).join(". "));
          queuedTriggered = [];
          resetListSession();
          if (proceed) {
            const destinationRow = selectedCoordinates().length > 1 && selectionEnd ? selectionEnd.r + 1 : r + 1;
            schedule(() => { clearSelection(); focusCell(destinationRow, c); }, announcementMoveDelay);
          }
          return;
        }
        if (!col.editable) {
          e.preventDefault();
          if (runCommitHook(r, c, "enter", false)) focusCell(r + 1, c);
          return;
        }
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        if (!col.editable) return;
        e.preventDefault();
        if (col.type === "list" && !col.allowBlank) {
          return announce("Value retained. Blank not allowed here.");
        }
        if (commit(r, col.key, isMulti(r, c) ? [] : "")) {
          paint(cell, r, c);
          queuedTriggered = [];
          runCommitHook(r, c, "delete");
          announce(["Cleared"].concat(queuedTriggered).join(". "));
          queuedTriggered = [];
        } else announce("Already empty");
        return;
      }

      if (isPrintable(e)) {
        if (col.type === "list" && col.editable) {
          e.preventDefault(); return listType(cell, r, c, e.key);
        }
        if (col.type === "text" && col.editable) {
          e.preventDefault();
          const existing = adapter.getValue(r, col.key);
          const seed = existing === "" ? e.key : existing + e.key;
          return editText(cell, r, c, seed);
        }
      }
    }

    // ---- Option / Control+Shift command layer --------------------------------
    // macOS consumes plain Option combos before Chrome ever sees them: VoiceOver
    // can claim Option+<letter> as an "Option key" command, and the OS text input
    // system treats Option as a compose modifier (Option+E/I/U/N/` are dead keys).
    // So Option+<key> is an unreliable accelerator on macOS and must never be the
    // only way to reach a command.
    //
    // Every command in this layer therefore answers to BOTH:
    //   Control + Shift + <key>   (primary; not claimed by VoiceOver or Chrome)
    //   Option  + <key>           (fallback; fine when no screen reader is running)
    //
    // Toggles use the Shift variants: Option+Shift+<key> / Control+Shift+<digit>.
    //
    // Returns true when the event was handled.
    const TOGGLE_COMMANDS = {
      C: ["speakColHeaders",      "Immediate column-header reading"],
      D: ["delayedColumnHeaders", "Delayed column-header reading"],
      R: ["speakRowHeaders",      "Row-header reading"],
      E: ["speakEntireRowOnMove", "Entire-row reading"]
    };
    // Control+Shift+C/R/E are already the read commands, so the toggles get a
    // digit alias on the Control+Shift layer. Host altShortcuts win over these.
    const TOGGLE_DIGIT_ALIAS = { "1": "C", "2": "D", "3": "R", "4": "E" };

    function runCommandLayer(e, r, c, col, isAltShift) {
      const ch = physicalKey(e);
      if (!ch) return false;

      // Host-defined commands are resolved FIRST so a host can override or extend
      // any built-in. Previously the built-in E/C/R ran first, which made a host
      // altShortcuts entry on those letters permanently unreachable.
      if (!isAltShift && altShortcuts[ch]) {
        e.preventDefault();
        altShortcuts[ch](makeCtx(r, c));
        return true;
      }

      const toggleKey = isAltShift ? ch : TOGGLE_DIGIT_ALIAS[ch];
      if (toggleKey && TOGGLE_COMMANDS[toggleKey]) {
        const [optName, label] = TOGGLE_COMMANDS[toggleKey];
        e.preventDefault();
        toggleMovementSpeech(optName, label);
        return true;
      }
      if (isAltShift) {
        if (ch === "G") { e.preventDefault(); findStep(lastFindQuery, -1); return true; }
        return false;
      }

      if (filterable && ch === "T") {
        e.preventDefault();
        openShortcutsMenu(true);
        return true;
      }
      if (config.sortable && (ch === "H" || ch === "Y" || ch === "0")) {
        e.preventDefault();
        if (ch === "H") cycleSort(c);
        else if (ch === "Y") toggleSortScope();
        else resetSort();
        return true;
      }
      if (ch === "N" || ch === "P") {
        e.preventDefault();
        jumpAttention(ch === "N" ? 1 : -1);
        return true;
      }
      if (ch === "]" || ch === "[") {
        e.preventDefault();
        jumpSection(ch === "]" ? 1 : -1);
        return true;
      }
      if (ch === "L") {
        e.preventDefault();
        schedule(announcePosition, 50);
        return true;
      }
      if (ch === "F") {
        e.preventDefault();
        openFindPopup();
        return true;
      }
      if (ch === "G") {
        e.preventDefault();
        findStep(lastFindQuery, 1);
        return true;
      }

      if (ch === "E") {
        e.preventDefault();
        // Defer so VoiceOver has finished processing the keydown before we speak.
        schedule(() => announceEntireRow(r), 50);
        return true;
      }
      if (ch === "C") {
        e.preventDefault();
        schedule(() => announce((col ? col.header : "") + ", column"), 50);
        return true;
      }
      if (ch === "S") {
        e.preventDefault();
        const info = moreInfoText(r, c);
        schedule(() => announce(info || "No more info."), 50);
        return true;
      }
      if (ch === "R") {
        e.preventDefault();
        const rh = r < 0 ? "" : adapter.getValue(r, rowHeaderKey);
        schedule(() => announce((rh || "none") + ", row header"), 50);
        return true;
      }
      return false;
    }

    function makeCtx(r, c) {
      return {
        r, c, col: cols[c],
        sourceRow: srcRow(r),
        getValue: (key) => adapter.getValue(r, key || cols[c].key),
        selectedCells: selectedCoordinates(),
        setValue: (value, key) => {
          const selected=selectedCoordinates();
          const rows=selected.length>1 ? [...new Set(selected.map(x=>x.r))] : [r];
          let changed=0;
          if (key) {
            const ci=cols.findIndex(x=>x.key===key);
            if(ci<0 && !allCols.some(x=>x.key===key)) return 0;
            rows.forEach(row=>{if(commit(row,key,value)){if(ci>=0)paint(cellAt(row,ci),row,ci);changed+=1;}});
          } else {
            const targets=selected.length>1?selected:[{r,c,key:cols[c].key}];
            targets.forEach(x=>{if(commit(x.r,x.key,value)){paint(cellAt(x.r,x.c),x.r,x.c);changed+=1;}});
          }
          announce(changed + (changed===1?" cell updated":" cells updated")); return changed;
        },
        forEachSelected: callback => selectedCoordinates().forEach(callback),
        announce, moveDown: () => focusCell(r + 1, c)
      };
    }

    function announceEntireRow(r, skipColumn) {
      if (r < 0) {
        announce("Header row. " + cols.map(c => c.header).join(", "));
        return;
      }
      const parts = [];
      cols.forEach((c, i) => { if (i !== skipColumn) parts.push(c.header + ", " + spoken(r, i)); });
      announce(parts.join(". "));
    }

    function directAnnounce(letter, r) {
      const list = announceMap[letter];
      let idx = 0;
      if (lastAnnounce.letter === letter) idx = (lastAnnounce.idx + 1) % list.length;
      lastAnnounce = { letter, idx };
      const c = list[idx];
      announce(cols[c].header + ", " + spoken(r, c));
    }

    // ---- text editing -----------------------------------------------------
    function editText(cell, r, c, seed) {
      const col = cols[c];
      const existing = adapter.getValue(r, col.key);
      editing = true;
      cell.classList.add("agrid-editing");
      cell.replaceChildren();
      cell.removeAttribute("aria-label");
      const input = el("input", null, { type: "text" });
      input.value = seed !== null ? seed : existing;
      input.setAttribute("aria-label",
        col.header + (col.editHint ? ", " + col.editHint : "") + ", editing");
      cell.appendChild(input);
      input.focus();
      if (seed === null && existing !== "") input.select();
      else input.setSelectionRange(input.value.length, input.value.length);

      let done = false;
      function finish(save) {
        if (done) return;
        let value = input.value;
        if (save && col.transform) value = col.transform(value);
        if (save && col.validate) {
          const res = col.validate(value);
          if (res !== true) {
            input.classList.add("agrid-invalid");
            announce((typeof res === "string" ? res : "Invalid value") + " Not saved.");
            input.focus();
            return;
          }
        }
        done = true; editing = false;
        const changed = save ? commit(r, col.key, value) : false;
        paint(cell, r, c);
        if (save) {
          // Announce the resulting value (or "cleared") rather than a generic
          // "saved", so Chrome users hear what changed.
          announce(value === "" ? "cleared" : value);
          if (runCommitHook(r, c, "enter", changed)) {
            focusCell(r + 1, c);
            return;
          }
        }
        cell.tabIndex = 0;
        cell.focus();
      }
      input.addEventListener("keydown", ev => {
        if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
        else if (ev.key === "Escape") {
          ev.preventDefault(); done = true; editing = false;
          paint(cell, r, c); cell.tabIndex = 0; cell.focus();
          announce("Cancelled");
        }
        else if (ev.key === "Tab") { finish(true); }
        ev.stopPropagation();
      });
      input.addEventListener("blur", () => { if (!done) finish(true); });
    }

    // ---- list (quick-set) cells -------------------------------------------
    function closeListPopup(restoreFocus) {
      if (!listPopup) return;
      const popup = listPopup;
      listPopup = null;
      popup.host.remove();
      const sourceCell = cellAt(popup.r, popup.c);
      if (sourceCell) {
        sourceCell.setAttribute("aria-expanded", "false");
        sourceCell.removeAttribute("aria-controls");
      }
      if (restoreFocus && !destroyed) {
        if (sourceCell) {
          sourceCell.tabIndex = 0;
          sourceCell.focus();
        }
      }
    }

    // Option+Down popup. Single-select cells get a filterable listbox where
    // Enter commits. Multi-select cells (col.multiple) get a checklist: Space
    // toggles, Enter on a typed filter toggles the top match and clears the
    // filter, Enter on an empty filter (or Tab / clicking away) saves, and
    // Escape clears the filter, then cancels.
    function openListPopup(cell, r, c) {
      const col = cols[c];
      const multi = isMulti(r, c);
      const items = (Array.isArray(col.list) ? col.list : [])
        .filter(opt => multi ? opt.value !== "" && opt.value != null : (col.allowBlank || opt.value !== ""));
      if (!items.length) {
        announce("No options available.");
        return;
      }

      closeListPopup(false);
      resetListSession();
      // Filterable combobox: focus stays in the text box while typing narrows
      // the listbox; aria-activedescendant tracks the highlighted option.
      const listId = instanceId + "-listbox";
      const host = el("div", "agrid-list-popup" + (multi ? " agrid-list-multi" : ""), { "data-agrid-owner": instanceId });
      const input = el("input", "agrid-list-filter", {
        type: "text",
        role: "combobox",
        "aria-label": "Filter " + col.header + " options" +
          (multi ? ", multiple choice, " + multiValues(adapter.getValue(r, col.key)).length + " checked" : ""),
        "aria-autocomplete": "list",
        "aria-expanded": "true",
        "aria-controls": listId,
        autocomplete: "off",
        spellcheck: "false"
      });
      input.value = "";
      const listbox = el("div", "agrid-list-options", {
        id: listId,
        role: "listbox",
        "aria-label": col.header + " options"
      });
      if (multi) listbox.setAttribute("aria-multiselectable", "true");
      host.appendChild(input);
      host.appendChild(listbox);
      const checked = new Set(multi ? multiValues(adapter.getValue(r, col.key)) : []);
      const original = sortMulti(col, [...checked]);
      const optionNodes = items.map((opt, index) => {
        const option = el("div", "agrid-list-option", {
          id: listId + "-opt-" + index,
          role: "option",
          "aria-selected": "false"
        });
        if (multi) {
          const box = el("span", "agrid-list-check", { "aria-hidden": "true" });
          const text = el("span", "agrid-list-label");
          text.textContent = opt.label;
          option.appendChild(box);
          option.appendChild(text);
          if (opt.speak) option.setAttribute("aria-label", opt.speak);
        } else {
          option.textContent = opt.label;
        }
        // keep focus in the filter box so the click lands before any blur
        option.addEventListener("mousedown", event => event.preventDefault());
        option.addEventListener("click", () => multi ? toggle(index, false) : choose(index));
        listbox.appendChild(option);
        return option;
      });
      if (multi) {
        const hint = el("div", "agrid-list-hint", { id: listId + "-hint" });
        hint.textContent = "Space checks. Type to filter, Enter checks the match. Enter with no filter saves. Escape cancels.";
        host.appendChild(hint);
        input.setAttribute("aria-describedby", listId + "-hint");
      }
      let visible = items.map((_, i) => i);
      let activeIndex = multi
        ? items.findIndex(opt => checked.has(opt.value))
        : items.findIndex(opt => opt.value === adapter.getValue(r, col.key));
      if (activeIndex < 0) activeIndex = 0;

      function paintChecks() {
        if (!multi) return;
        optionNodes.forEach((option, i) => {
          const on = checked.has(items[i].value);
          option.setAttribute("aria-selected", on ? "true" : "false");
          option.classList.toggle("agrid-list-option-checked", on);
        });
      }
      function activate(index) {
        optionNodes.forEach((option, i) => {
          if (!multi) option.setAttribute("aria-selected", i === index ? "true" : "false");
          option.classList.toggle("agrid-list-option-active", i === index);
        });
        activeIndex = index;
        if (index < 0) { input.removeAttribute("aria-activedescendant"); return; }
        const active = optionNodes[index];
        input.setAttribute("aria-activedescendant", active.getAttribute("id"));
        if (typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
      }
      function step(delta) {
        if (!visible.length) return;
        const pos = visible.indexOf(activeIndex);
        const next = pos < 0 ? (delta > 0 ? 0 : visible.length - 1)
          : (pos + delta + visible.length) % visible.length;
        activate(visible[next]);
      }
      function optionText(opt) {
        return (String(opt.label || "") + " " + String(opt.speak || "")).toLowerCase();
      }
      function applyFilter() {
        const q = String(input.value || "").trim().toLowerCase();
        const starts = [], contains = [];
        items.forEach((opt, i) => {
          if (!q) { starts.push(i); return; }
          const label = String(opt.label || "").toLowerCase();
          const text = optionText(opt);
          if (label.startsWith(q) || String(opt.speak || "").toLowerCase().startsWith(q)) starts.push(i);
          else if (text.includes(q)) contains.push(i);
        });
        visible = starts.concat(contains);
        optionNodes.forEach((option, i) => {
          const show = visible.includes(i);
          option.hidden = !show;
          if (show) option.removeAttribute("aria-hidden"); else option.setAttribute("aria-hidden", "true");
        });
        // matches are listed in rank order
        visible.concat(items.map((_, i) => i).filter(i => !visible.includes(i)))
          .forEach(i => listbox.appendChild(optionNodes[i]));
        if (!visible.length) {
          activate(-1);
          announce("No matches.");
        } else {
          activate(q ? visible[0] : (visible.includes(activeIndex) ? activeIndex : visible[0]));
          if (q) announce(visible.length + (visible.length === 1 ? " match." : " matches."));
        }
      }

      function choose(index) {
        if (index < 0 || !items[index]) return;
        const opt = items[index];
        closeListPopup(true);
        commitListQuick(cell, r, c, opt);
      }
      function toggle(index, clearFilter) {
        if (index < 0 || !items[index]) return;
        const opt = items[index];
        if (checked.has(opt.value)) checked.delete(opt.value); else checked.add(opt.value);
        paintChecks();
        if (clearFilter && input.value) { input.value = ""; applyFilter(); }
        activate(index);
        announce(optSpeak(opt) + (checked.has(opt.value) ? " checked" : " not checked") +
          ". " + checked.size + " selected.");
      }
      // Saves the checklist. Returns false (and stays open) when a blank is
      // not allowed and nothing is checked.
      function saveMulti(fromBlur) {
        const values = sortMulti(col, [...checked]);
        if (!values.length && !col.allowBlank && !fromBlur) {
          announce("Choose at least one option.");
          return false;
        }
        closeListPopup(!fromBlur);
        if (sameValue(values, original) || (!values.length && !col.allowBlank)) {
          if (!fromBlur) announce(col.header + ", " + speakValues(col, original) + ". No change.");
          return true;
        }
        commitListValue(cell, r, c,
          target => isMulti(target.r, c) ? values.slice() : (values[0] != null ? values[0] : ""),
          values.length ? speakValues(col, values) : "none selected");
        return true;
      }

      input.addEventListener("input", applyFilter);
      host.addEventListener("focusout", event => {
        const next = event.relatedTarget;
        if (next && typeof host.contains === "function" && host.contains(next)) return;
        if (!listPopup || listPopup.host !== host) return;
        if (multi) saveMulti(true); else closeListPopup(false);
      });
      host.addEventListener("keydown", event => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          step(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          step(-1);
        } else if ((event.key === "Home" || event.key === "End") && !input.value) {
          event.preventDefault();
          if (visible.length) activate(event.key === "Home" ? visible[0] : visible[visible.length - 1]);
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (multi && (!input.value.trim() || event.metaKey || event.ctrlKey)) saveMulti(false);
          else if (!visible.includes(activeIndex)) announce("No matches.");
          else if (multi) toggle(activeIndex, true);
          else choose(activeIndex);
        } else if (event.key === " " && !input.value) {
          event.preventDefault();
          if (multi) toggle(activeIndex, false); else choose(activeIndex);
        } else if (event.key === "Escape" && multi && input.value) {
          event.preventDefault();
          input.value = "";
          applyFilter();
          announce("Filter cleared.");
        } else if (event.key === "Escape") {
          event.preventDefault();
          closeListPopup(true);
          if (multi) announce("Cancelled. " + col.header + ", " + speakValues(col, original) + ".");
        } else if (event.key === "Tab") {
          event.preventDefault();
          if (multi) saveMulti(false); else closeListPopup(true);
        }
        event.stopPropagation();
      });

      overlayRoot().appendChild(host);
      if (typeof cell.getBoundingClientRect === "function") {
        const rect = cell.getBoundingClientRect();
        const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 0;
        const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0;
        const width = Math.max(160, rect.width);
        const popupRect = typeof host.getBoundingClientRect === "function"
          ? host.getBoundingClientRect()
          : { width, height: 0 };
        const left = viewportWidth
          ? Math.max(0, Math.min(rect.left, viewportWidth - Math.max(width, popupRect.width)))
          : Math.max(0, rect.left);
        let top = Math.max(0, rect.bottom);
        if (viewportHeight && top + popupRect.height > viewportHeight && rect.top >= popupRect.height) {
          top = rect.top - popupRect.height;
        } else if (viewportHeight) {
          host.style.maxHeight = Math.max(96, viewportHeight - top - 8) + "px";
        }
        host.style.left = left + "px";
        host.style.top = top + "px";
        host.style.minWidth = width + "px";
      }
      listPopup = { host, r, c };
      cell.setAttribute("aria-expanded", "true");
      cell.setAttribute("aria-controls", listId);
      paintChecks();
      activate(activeIndex);
      input.focus();
    }

    function resetListSession() {
      if (listPreview) {
        const previewCell = cellAt(listPreview.r, listPreview.c);
        if (previewCell) paint(previewCell, listPreview.r, listPreview.c);
        if (listPreview.r === cur.r && listPreview.c === cur.c) focusSpeechActive = false;
        listPreview = null;
      }
      listBuf = { key: null, buffer: "", matches: [], cycle: 0 };
      if (listTimer) { cancelScheduled(listTimer); listTimer = null; }
    }
    function resetListSessionKeep(sessionKey) {
      listBuf = { key: sessionKey, buffer: "", matches: [], cycle: 0 };
    }
    function armListIdle() {
      if (listTimer) clearTimeout(listTimer);
      listTimer = schedule(resetListSession, 1000);
    }

    function listType(cell, r, c, ch) {
      const col = cols[c];
      const sessionKey = col.key + ":" + r;
      const items = col.list.filter(o => o.value !== "");
      if (listBuf.key !== sessionKey) {
        listBuf = { key: sessionKey, buffer: "", matches: [], cycle: 0 };
      }
      const chL = ch.toLowerCase();
      const hasKeys = items.some(o => o.keys && o.keys.length);
      if (hasKeys) return listTypeKeys(cell, r, c, chL, items, sessionKey);
      return listTypePrefix(cell, r, c, chL, items, sessionKey);
    }

    // Explicit-hotkey mode: each option may define keys:["t"] etc. Options
    // without keys derive their key from the label (so digits still work).
    function listTypeKeys(cell, r, c, chL, items, sessionKey) {
      const triggers = items.map(o => ({
        opt: o,
        keys: (o.keys && o.keys.length ? o.keys : [o.label]).map(s => String(s).toLowerCase())
      }));
      const buffer = listBuf.buffer + chL;
      const exact = triggers.filter(t => t.keys.includes(buffer));
      const longer = triggers.filter(t => t.keys.some(k => k.length > buffer.length && k.startsWith(buffer)));

      if (exact.length >= 1 && longer.length === 0) {
        commitListQuick(cell, r, c, exact[0].opt); resetListSession(); return;
      }
      if (exact.length === 0 && longer.length === 0) {
        announce("No match for " + chL);
        resetListSessionKeep(sessionKey);
        return;
      }
      // ambiguous: a longer key still matches; preview and wait for more/Enter
      const previewOpt = (exact[0] || longer[0]).opt;
      listBuf.buffer = buffer;
      listBuf.matches = exact.concat(longer).map(t => t.opt);
      listBuf.cycle = 0;
      previewList(cell, r, c, previewOpt);
      armListIdle();
    }

    // Prefix mode (no explicit keys): first-letter matching, repeat-to-cycle,
    // multi-char filtering, and digit priority after a shared alphabetic prefix.
    function listTypePrefix(cell, r, c, chL, items, sessionKey) {
      const labels = items.map(o => o.label);
      const cp = commonPrefix(labels);
      let buf = listBuf.buffer;

      if (buf === "" && /^[0-9]$/.test(chL)) {
        const digitMatches = items.filter(
          o => o.label.slice(cp.length).toLowerCase() === chL);
        if (digitMatches.length === 1) {
          commitListQuick(cell, r, c, digitMatches[0]); resetListSession(); return;
        }
      }
      if (buf === "" && cp && chL !== cp[0]) buf = cp;

      const next = buf + chL;
      const matches = items.filter(o => o.label.toLowerCase().startsWith(next));

      if (matches.length === 0) {
        const singleMatches = items.filter(o => o.label.toLowerCase().startsWith(chL));
        if (buf === chL && singleMatches.length > 1) {
          listBuf.cycle = (listBuf.cycle + 1) % singleMatches.length;
          listBuf.matches = singleMatches;
          previewList(cell, r, c, singleMatches[listBuf.cycle]);
          armListIdle();
          return;
        }
        if (buf === "" && singleMatches.length > 1) {
          listBuf.buffer = chL; listBuf.cycle = 0; listBuf.matches = singleMatches;
          previewList(cell, r, c, singleMatches[0]);
          armListIdle();
          return;
        }
        announce("No match for " + chL);
        resetListSessionKeep(sessionKey);
        return;
      }
      if (matches.length === 1) {
        commitListQuick(cell, r, c, matches[0]); resetListSession(); return;
      }
      listBuf.buffer = next; listBuf.cycle = 0; listBuf.matches = matches;
      previewList(cell, r, c, matches[0]);
      armListIdle();
    }

    function previewList(cell, r, c, opt) {
      listPreview = { r, c };
      cell.textContent = opt.label;
      announce(optSpeak(opt) + ". Keep typing or press Enter.");
    }

    // Quick-set commit: honours moveOnSelect. When it does NOT move, focus stays
    // so the value announcement is not interrupted by a focus change (the
    // VoiceOver issue). Enter always advances via the keydown handler instead.
    // Quick-set in a multi-select cell replaces the choices with just that one.
    function quickValue(r, c, opt) {
      if (!isMulti(r, c)) return opt.value;
      return opt.value === "" || opt.value == null ? [] : [opt.value];
    }
    function commitListQuick(cell, r, c, opt) {
      commitListValue(cell, r, c, target => quickValue(target.r, c, opt), optSpeak(opt));
    }
    // Shared commit for quick-set, the popup and the multi-select checklist.
    // valueFor(target) gives the value for each selected target cell.
    function commitListValue(cell, r, c, valueFor, speech) {
      const col = cols[c];
      listPreview = null;
      const targets = selectionTargetsForColumn(c);
      let changed = 0;
      targets.forEach(target => { if (commit(target.r, col.key, valueFor(target))) { paint(cellAt(target.r,c),target.r,c); changed += 1; } });
      if (targets.length === 1) paint(cell, r, c);
      // Include column header in announcement so screen readers hear "Priority, P0"
      queuedTriggered = [];
      const proceed = runCommitHook(r, c, "select");
      announce([(col ? col.header + ", " : "") + speech + (targets.length > 1 ? ". " + changed + " selected cells updated" : "")].concat(queuedTriggered).join(". "));
      queuedTriggered = [];
      if (movesOnSelect(col) && proceed) {
        const destinationRow = targets.length > 1 && selectionEnd ? selectionEnd.r + 1 : r + 1;
        schedule(() => { clearSelection(); focusCell(destinationRow, c); }, announcementMoveDelay);
      } else {
        // Defer the aria-label update so the live-region announcement fires first.
        // Updating aria-label synchronously causes VoiceOver to interrupt the
        // role="alert" announcement by reading the label mutation instead.
        schedule(() => {
          // In focus mode the announcement IS the focused cell's label; rewriting
          // it here would erase the message before it is spoken.
          if (focusSpeechActive) return;
          const t = cellAt(r, c);
          if (t) t.setAttribute("aria-label", cellLabel(r, c));
        }, 100);
      }
    }

    // ---- options / lifecycle ---------------------------------------------
    function setOption(name, value, silent) {
      opts[name] = value;
      const t = cellAt(cur.r, cur.c);
      if (t && cur.r >= 0 && !focusSpeechActive) t.setAttribute("aria-label", cellLabel(cur.r, cur.c));
      saveSettings();
      if (!silent) announce(name.replace("speak", "Speak ") + " " + (value ? "on" : "off"));
    }

    initSort();
    render();

    return {
      focusCell,
      getData() { return adapter._rows ? adapter._rows.slice() : null; },
      getValue: (r, key) => adapter.getValue(r, key),
      setValue(r, key, value) {
        if (r < 0) return false;
        const ci = cols.findIndex(x => x.key === key);
        if (ci < 0) return false;
        if (commit(r, key, value)) {
          paint(cellAt(r, ci), r, ci);
          return true;
        }
        return false;
      },
      setOption,
      getOption: (name) => opts[name],
      setSpeechMode,
      getSpeechMode: () => speechMode,
      getSelectedCells: () => selectedCoordinates().map(x => ({r:x.r,c:x.c,key:x.key})),
      clearSelection,
      refresh() { ensureOrder(); render(); paintSelection(); },
      getRowCount: () => NR(),
      // The row and column of the cursor, even while focus is outside the grid.
      getCursor: () => (cur.r < 0 ? null : { r: cur.r, c: cur.c, key: cols[cur.c] ? cols[cur.c].key : null }),
      // Sorting. Rows are addressed by view row everywhere; getSourceRow maps a
      // view row to the host's own row index.
      getSourceRow: srcRow,
      getSort: () => ({ key: sortState ? sortState.key : null, dir: sortState ? sortState.dir : null, scope: sortScope }),
      getSortOrder: () => (sortState && sortOrder && config.rowIdKey ? sortOrder.map(i => baseAdapter.getValue(i, config.rowIdKey)) : null),
      setSort(key, dir) {
        if (!config.sortable) return false;
        if (key == null || dir == null) { applySort(null, sortScope, () => "Original order restored."); return true; }
        if (!validSort({ key, dir })) return false;
        applySort({ key, dir }, sortScope, sortSummary);
        return true;
      },
      setSortScope,
      resetSort,
      // Filtering and hidden columns (config.filterable). A filter is
      // { text, values } for one column key; hidden columns are column keys.
      // getFilterKeep lists the ids of shown rows that no longer match, so a host
      // that re-mounts after an edit can pass them back as config.filterKeep.
      getFilters: () => JSON.parse(JSON.stringify(filters)),
      getFilterKeep: () => (filtersActive() && order && config.rowIdKey
        ? order.filter(i => !rowMatches(i)).map(i => baseAdapter.getValue(i, config.rowIdKey)) : []),
      setFilter: (key, spec) => setFilter(key, spec, false),
      clearFilters: () => clearFilters(false),
      getHiddenColumns: () => [...hiddenCols],
      setHiddenColumns: keys => setHiddenColumns(keys || [], false),
      openFilterDialog: () => openShortcutsMenu(true),
      // Quietly repaint values the host derived elsewhere (for example inherited
      // or computed cells). No undo entry, no onChange/onCommit, no speech.
      // `changes` is [{ r, key, value }]; returns how many cells changed.
      syncValues(changes) {
        if (destroyed || !Array.isArray(changes)) return 0;
        let changed = 0;
        changes.forEach(change => {
          if (!change) return;
          const r = change.r, ci = cols.findIndex(x => x.key === change.key);
          if ((ci < 0 && !allCols.some(x => x.key === change.key)) || r < 0 || r >= NR()) return;
          if (adapter.getValue(r, change.key) === change.value) return;
          adapter.setValue(r, change.key, change.value);
          const cell = ci >= 0 ? cellAt(r, ci) : null;
          if (cell) {
            // A focus-channel announcement lives in the focused label; keep it.
            const keep = r === cur.r && ci === cur.c && focusSpeechActive ? cell.getAttribute("aria-label") : null;
            paint(cell, r, ci);
            if (keep != null) cell.setAttribute("aria-label", keep);
          }
          changed += 1;
        });
        return changed;
      },
      // Where focus is inside this grid, or null when focus is elsewhere. While
      // an onCommit hook is running, `trigger` reports what caused the commit
      // so a host that re-mounts the grid can honour Enter's move-down.
      getFocusedCell() {
        if (destroyed || cur.r < 0 || typeof document === "undefined") return null;
        const active = document.activeElement;
        if (!active || !(active === gridEl || (gridEl.contains && gridEl.contains(active)))) return null;
        const col = cols[cur.c];
        return {
          r: cur.r, c: cur.c, key: col ? col.key : null,
          trigger: activeCommit && activeCommit.r === cur.r && activeCommit.c === cur.c ? activeCommit.trigger : null
        };
      },
      // Put focus back after the host rebuilt the grid. Speaks "Header, value"
      // once, with no delayed header or row-reading, so it reads like the
      // confirmation of the change that caused the rebuild.
      restoreFocus(r, c) {
        if (destroyed) return;
        // c is a column key (preferred, because hidden columns shift indices) or an index.
        if (typeof c === "string") c = Math.max(0, cols.findIndex(x => x.key === c));
        r = clamp(r, 0, Math.max(0, NR() - 1));
        c = clamp(c, 0, NC - 1);
        if (NR() === 0) return;
        const col = cols[c];
        const label = col.header + ", " + spoken(r, c) + (col.editable ? ", editable" : "");
        cur = { r, c };
        focusCell(r, c, { suppressMovementAnnouncements: true, ariaLabel: label });
      },
      // Undo/redo history, for hosts that rebuild the grid and want to keep it.
      getHistory() {
        const copy = x => x.id != null
          ? { r: x.r, id: x.id, key: x.key, oldValue: x.oldValue, newValue: x.newValue }
          : { r: x.r, key: x.key, oldValue: x.oldValue, newValue: x.newValue };
        return { undo: undoStack.map(copy), redo: redoStack.map(copy) };
      },
      setHistory(history) {
        // An entry may name a row that is not in the grid (`r: -1` plus its row
        // `id`); undoing it calls config.onAbsentReplay, which the host must supply.
        const absent = x => x.r === -1 && x.id != null && typeof config.onAbsentReplay === "function";
        const valid = x => x && allCols.some(c => c.key === x.key) &&
          (absent(x) || (Number.isInteger(x.r) && x.r >= 0 && x.r < NR()));
        const copy = x => absent(x)
          ? { r: -1, id: x.id, key: x.key, oldValue: x.oldValue, newValue: x.newValue }
          : { r: x.r, key: x.key, oldValue: x.oldValue, newValue: x.newValue };
        undoStack.length = 0; redoStack.length = 0;
        ((history && history.undo) || []).filter(valid).slice(-undoDepth).forEach(x => undoStack.push(copy(x)));
        ((history && history.redo) || []).filter(valid).slice(-undoDepth).forEach(x => redoStack.push(copy(x)));
      },
      undo,
      redo,
      findNext: query => findStep(query == null ? lastFindQuery : (lastFindQuery = String(query)), 1),
      destroy() {
        if (destroyed) return;
        closeListPopup(false);
        closeFindPopup(false);
        if (shortcutsDialog) shortcutsDialog.dismiss();
        removeToolbar();
        destroyed = true;
        timers.forEach(clearTimeout);
        timers.clear();
        resetListSession();
        gridEl.removeEventListener("keydown", onKeyDown);
        gridEl.removeEventListener("copy", onCopy);
        gridEl.removeEventListener("paste", onPaste);
        document.querySelectorAll('[data-agrid-owner="' + instanceId + '"]').forEach(node => node.remove());
        announcer.destroy();
        gridEl.remove();
        container.classList.remove("agrid-root");
      },
      _adapter: adapter
    };
  }

  function normalizeColumn(c, i) {
    if (!c || typeof c !== "object") throw new TypeError("Column " + (i + 1) + " must be an object.");
    if (c.key == null || String(c.key).trim() === "") throw new TypeError("Column " + (i + 1) + " requires a non-empty key.");
    const type = c.type || (c.list ? "list" : (c.editable ? "text" : "readonly"));
    return {
      key: c.key,
      header: c.header || c.label || c.key,
      type,
      editable: c.editable != null ? c.editable : (type !== "readonly"),
      list: c.list || null,
      allowBlank: c.allowBlank != null ? c.allowBlank : true,
      multiple: c.multiple || null,
      announceKey: c.announceKey || null,
      validate: c.validate || null,
      transform: c.transform || null,
      display: c.display || null,
      speak: c.speak || null,
      moreInfo: c.moreInfo || null,
      needsAttention: c.needsAttention != null ? c.needsAttention : null,
      editHint: c.editHint || null,
      onCommit: c.onCommit || null,
      sortable: c.sortable,           // undefined -> sortable when the grid is
      sortValue: c.sortValue || null,
      moveOnSelect: c.moveOnSelect,   // undefined -> use grid default
      width: c.width || "1 1 0",
      isHeader: !!c.isHeader
    };
  }

  const AccessibleGrid = { create, _arrayAdapter: arrayAdapter };
  return AccessibleGrid;
});
