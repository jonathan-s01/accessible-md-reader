/*
 * app.js - MD Reader document view.
 *
 * Source of truth is S.lines (the file's lines; S.eols has each one's ending). Every rendered leaf block and
 * table knows its line range, so an edit replaces just those lines. Re-rendering
 * (edit or symbol toggles) always reparses S.lines.
 *
 * Commands (handled here so they work even when focus is in the grid):
 *   Cmd+E               editing on/off (editing forces symbols shown)
 *   Cmd+Shift+M         symbols shown/hidden
 *   Cmd+Option+1/2/3    current table: normal / linear / grid (editing: opens it in a pop-up)
 *   Cmd+Option+Shift+1/2/3  default table view
 *   Cmd+S               save
 *   Option+H, K, L, I, T, Q, G, X, 1-6 (Shift: previous)  jump, in either mode (see Reader)
 */
(function () {
  "use strict";

  const VIEWS = ["normal", "linear", "grid"];
  const VIEW_NAMES = { normal: "table", linear: "linear", grid: "grid" };
  // Linear view: which rows get "Header: " labels. "firstRow" | "everyRow" | "none"
  const LINEAR_LABELS = "firstRow";

  const S = {
    loaded: false, lines: [""], eols: [""], eol: "\n", editing: false, symbols: false, symbolsBeforeEdit: false,
    defaultView: "normal", tableViews: {}, filename: "", baseURL: "",
    leaves: [], tables: [], grids: [], lastTable: -1
  };
  const docEl = document.getElementById("doc");

  // ---------- native bridge ----------
  function native(msg) {
    try { window.webkit.messageHandlers.app.postMessage(msg); }
    catch (_) { if (msg.type === "announce") console.log("announce:", msg.text); }
  }
  function announce(text) { setTimeout(() => native({ type: "announce", text }), 150); }
  function pushState() {
    native({ type: "state", editing: S.editing, symbols: S.symbols, defaultView: S.defaultView });
  }

  // ---------- utils ----------
  const esc = MD.esc;
  function resolve(u) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("#") || !S.baseURL) return u;
    try { return new URL(u, S.baseURL).href; } catch (_) { return u; }
  }
  const inl = s => MD.inline(s, { resolve });
  function el(tag, attrs, text) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  function editable(e) {
    e.setAttribute("contenteditable", "plaintext-only");
    e.setAttribute("spellcheck", "true");
  }
  // Text of a contenteditable element, newlines preserved.
  function readText(root) {
    let out = "";
    (function walk(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out += c.data;
        else if (c.nodeName === "BR") { if (c.nextSibling || c.parentNode !== root) out += "\n"; }
        else {
          if (/^(DIV|P)$/.test(c.nodeName) && out && !out.endsWith("\n")) out += "\n";
          walk(c);
        }
      }
    })(root);
    return out.replace(/\u00a0/g, " ");
  }
  const rawOf = b => S.lines.slice(b.start, b.end).join("\n");

  // ---------- rendering ----------
  function reparse() {
    const parsed = MD.parse(S.lines.join("\n"));
    S.lines = parsed.lines;
    S.leaves = MD.leaves(parsed.blocks);
    S.leaves.forEach((l, i) => { l.idx = i; });
    S.tables = S.leaves.filter(l => l.type === "table");
    S.tables.forEach((t, k) => { t.k = k; });
    return parsed;
  }
  function render(anchor) {
    S.grids.forEach(g => { try { g.destroy(); } catch (_) {} });
    S.grids = [];
    popup = null;
    const parsed = reparse();

    docEl.classList.toggle("symbols", S.symbols);
    docEl.classList.toggle("editing", S.editing);
    if (S.editing) {
      // Edit mode: the whole file in one plain text area.
      docEl.innerHTML = "";
      const ta = el("textarea", { class: "src", spellcheck: "true", "aria-label": `${S.filename || "Document"}, editing` });
      ta.value = S.lines.join("\n");
      docEl.appendChild(ta);
    } else {
      docEl.innerHTML = blocksHTML(parsed.blocks);
      docEl.querySelectorAll(".tbl-slot").forEach(slot => placeTable(+slot.dataset.t, slot));
    }
    Reader.setup();
    if (anchor != null) restore(anchor);
    pushState();
  }

  function blocksHTML(blocks) {
    let h = "";
    for (const b of blocks) {
      if (b.leaf) h += leafHTML(b);
      else if (b.type === "blockquote") h += `<blockquote data-line="${b.start}">${blocksHTML(b.children)}</blockquote>`;
      else if (b.type === "list") {
        const tag = b.ordered ? "ol" : "ul";
        const start = b.ordered && b.startNum !== 1 ? ` start="${b.startNum}"` : "";
        h += `<${tag} role="list"${start} class="${b.loose ? "loose" : "tight"}">`;
        for (const it of b.items) {
          let box = "";
          if (it.task !== null && !S.symbols) {
            box = `<input type="checkbox" disabled${it.task ? " checked" : ""} aria-label="${it.task ? "done" : "not done"}"> `;
          }
          h += `<li data-line="${it.start}">${box}${blocksHTML(it.children)}</li>`;
        }
        h += `</${tag}>`;
      }
    }
    return h;
  }

  function leafHTML(b) {
    const base = `data-b="${b.idx}" data-line="${b.start}" data-type="${b.type}"${b.type === "code" && b.lang ? ` data-lang="${esc(b.lang)}"` : ""}`;
    if (b.type === "table") return `<div class="tbl-slot" data-t="${b.k}"></div>`;
    if (S.symbols) {
      const ed = S.editing ? ` contenteditable="plaintext-only" spellcheck="true"` : "";
      const raw = esc(rawOf(b));
      if (b.type === "heading") return `<h${b.level} class="blk raw" ${base}${ed}>${raw}</h${b.level}>`;
      if (b.type === "code" || b.type === "html") return `<pre class="blk raw" ${base}${ed}>${raw}</pre>`;
      return `<p class="blk raw" ${base}${ed}>${raw}</p>`;
    }
    const fx = "";
    if (b.type === "heading") return `<h${b.level} class="blk" ${base}${fx}>${inl(b.text)}</h${b.level}>`;
    if (b.type === "paragraph") return `<p class="blk" ${base}${fx}>${inl(b.text)}</p>`;
    if (b.type === "code") return `<pre class="blk" ${base}${fx}><code>${esc(b.text)}</code></pre>`;
    if (b.type === "html") return `<pre class="blk html" ${base}${fx}>${esc(b.text)}</pre>`;
    if (b.type === "hr") return `<hr class="blk" ${base}${fx}>`;
    return "";
  }

  // ---------- tables ----------
  function viewOf(k) { return S.tableViews[k] || S.defaultView; }

  function placeTable(k, replaceNode) {
    const t = S.tables[k];
    const view = viewOf(k);
    const nRows = t.rows.length, nCols = t.header.length;
    const sec = el("section", { class: "tbl", "data-t": k, "data-b": t.idx, "data-line": t.start, tabindex: S.editing ? "-1" : null, "aria-label": `Table ${k + 1}` });
    const bar = el("div", { class: "tbar" });
    bar.appendChild(el("span", { class: "tinfo" }, `Table ${k + 1}: ${nCols} columns, ${nRows} rows.${S.editing ? "" : " Tab to enter, Escape to leave."}`));
    const lab = el("label", { class: "tview", contenteditable: S.editing ? null : "false" }, "View ");
    const sel = el("select");
    VIEWS.forEach(v => { const o = el("option", { value: v }, VIEW_NAMES[v]); if (v === view) o.selected = true; sel.appendChild(o); });
    sel.addEventListener("change", () => setTableView(k, sel.value, true));
    lab.appendChild(sel);
    bar.appendChild(lab);
    sec.appendChild(bar);
    const host = el("div", { class: "thost", contenteditable: S.editing ? null : "false" });
    sec.appendChild(host);
    replaceNode.replaceWith(sec);
    if (view === "grid") buildGrid(t, host);
    else if (view === "linear") buildLinear(t, host);
    else buildNormal(t, host);
    return sec;
  }

  function fillCell(e, raw, r, c) {
    if (S.symbols) e.textContent = raw; else e.innerHTML = inl(MD.cellSource(raw));
    e.dataset.cell = r + "," + c;
    if (S.editing) editable(e); else e.tabIndex = -1;
  }

  function buildNormal(t, host) {
    const table = el("table");
    const thead = el("thead"), htr = el("tr");
    t.header.forEach((h, c) => {
      const th = el("th", { scope: "col" });
      if (t.align[c]) th.style.textAlign = t.align[c];
      fillCell(th, h, -1, c);
      htr.appendChild(th);
    });
    thead.appendChild(htr); table.appendChild(thead);
    const tbody = el("tbody");
    t.rows.forEach((row, r) => {
      const tr = el("tr");
      row.forEach((v, c) => {
        const td = el("td");
        if (t.align[c]) td.style.textAlign = t.align[c];
        fillCell(td, v, r, c);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    host.appendChild(table);
  }

  function buildLinear(t, host) {
    const label = c => S.symbols ? t.header[c] : MD.plainOf(MD.cellSource(t.header[c]));
    if (!t.rows.length) {
      const ul = el("ul", { role: "list", class: "lrow", "aria-label": "Header row" });
      t.header.forEach((h, c) => { const li = el("li"); const v = el("span", { class: "cv" }); fillCell(v, h, -1, c); li.appendChild(v); ul.appendChild(li); });
      host.appendChild(ul);
      return;
    }
    t.rows.forEach((row, r) => {
      const ul = el("ul", { role: "list", class: "lrow", "aria-label": `Row ${r + 1} of ${t.rows.length}` });
      row.forEach((v, c) => {
        const li = el("li");
        const withLabel = LINEAR_LABELS === "everyRow" || (LINEAR_LABELS === "firstRow" && r === 0);
        if (withLabel) li.appendChild(el("span", { class: "lh" }, label(c) + ": "));
        const span = el("span", { class: "cv" });
        fillCell(span, v, r, c);
        li.appendChild(span);
        ul.appendChild(li);
      });
      host.appendChild(ul);
    });
  }

  function buildGrid(t, host) {
    if (!window.AccessibleGrid) { host.textContent = "Accessible Grid failed to load."; return; }
    const val = v => S.symbols ? v : MD.plainOf(MD.cellSource(v));
    const columns = t.header.map((h, c) => ({
      key: "c" + c, header: val(h) || `Column ${c + 1}`,
      type: S.editing ? "text" : "readonly", editable: S.editing
    }));
    const rows = t.rows.map(row => { const o = {}; row.forEach((v, c) => { o["c" + c] = val(v); }); return o; });
    const g = AccessibleGrid.create(host, {
      label: `Table ${t.k + 1}`,
      columns, rows,
      persistSettings: false,
      onChange: (r, key, nv, _ov, src) => cellEdited(t, src == null ? r : src, +key.slice(1), nv == null ? "" : String(nv))
    });
    g._mdTable = t.k;
    S.grids.push(g);
  }

  function rebuildTable(k) {
    const old = docEl.querySelector(`section.tbl[data-t="${k}"]`);
    if (!old) return null;
    S.grids = S.grids.filter(g => { if (g._mdTable === k) { try { g.destroy(); } catch (_) {} return false; } return true; });
    return placeTable(k, old);
  }

  function focusTable(sec, k) {
    const view = viewOf(k);
    if (view === "grid") {
      const g = S.grids.find(x => x._mdTable === k);
      if (g) { try { g.focusCell(S.tables[k].rows.length ? 0 : -1, 0); return; } catch (_) {} }
    }
    const first = sec.querySelector("[data-cell]");
    (first || sec).focus();
  }

  function currentTable() {
    const a = document.activeElement;
    const s = a && a.closest && a.closest("section.tbl");
    if (s) return +s.dataset.t;
    const sel = window.getSelection();
    if (sel && sel.anchorNode) {
      const n = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
      const s2 = n && n.closest && n.closest("section.tbl");
      if (s2) return +s2.dataset.t;
    }
    if (S.lastTable >= 0 && S.lastTable < S.tables.length) return S.lastTable;
    if (S.tables.length === 1) return 0;
    return -1;
  }

  function setTableView(k, view, fromSelect) {
    if (k < 0) { announce(S.tables.length ? "Move into a table first." : "This document has no tables."); return; }
    if (view === S.defaultView) delete S.tableViews[k]; else S.tableViews[k] = view;
    native({ type: "tableViews", map: S.tableViews });
    const sec = rebuildTable(k);
    if (sec) focusTable(sec, k);
    announce(`Table ${k + 1}, ${VIEW_NAMES[view]} view.`);
  }

  function setDefaultView(view) {
    S.defaultView = view;
    native({ type: "prefs", defaultView: S.defaultView, symbols: S.editing ? S.symbolsBeforeEdit : S.symbols });
    // Per-table choices equal to the new default are no longer overrides.
    for (const k in S.tableViews) if (S.tableViews[k] === view) delete S.tableViews[k];
    native({ type: "tableViews", map: S.tableViews });
    const focusedK = currentTable();
    S.tables.forEach((_, k) => { if (!S.tableViews[k]) rebuildTable(k); });
    if (focusedK >= 0 && !S.tableViews[focusedK]) {
      const sec = docEl.querySelector(`section.tbl[data-t="${focusedK}"]`);
      if (sec) focusTable(sec, focusedK);
    }
    pushState();
    announce(`Default table view: ${VIEW_NAMES[view]}.`);
  }

  // ---------- editing ----------
  const fileText = () => MD.joinLines(S.lines, S.eols);
  function setLines(lines) {
    S.eols = MD.carryEols(S.lines, S.eols, lines, S.eol);
    S.lines = lines;
    if (S.loaded) native({ type: "changed", text: fileText() });
  }
  // A grid cell being typed in is only stored when its editor closes; losing focus stores it.
  function commitOpenCell() {
    const a = document.activeElement;
    if (a && a.matches(".agrid-editing input")) a.blur();
  }

  function cellEdited(t, r, c, value) {
    value = value.replace(/\r?\n/g, " ").trim();
    if (r === -1) t.header[c] = value; else if (t.rows[r]) t.rows[r][c] = value; else return;
    const lines = S.lines.slice();
    MD.spliceLeaf(lines, S.leaves, t, MD.tableToLines(t));
    setLines(lines);
    Reader.edited();
  }

  const srcArea = () => docEl.querySelector("textarea.src");
  function lineOffset(ta, line) {
    let off = 0;
    const ls = ta.value.split("\n");
    for (let n = 0; n < Math.min(line, ls.length - 1); n++) off += ls[n].length + 1;
    return off;
  }
  function caretLine(ta) { return ta.value.slice(0, ta.selectionStart).split("\n").length - 1; }
  function caretToLine(ta, line, col) {
    const off = lineOffset(ta, line) + (col || 0);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(off, off);
    // WebKit doesn't scroll a text area to a caret set by script; measure it with a hidden copy.
    const cs = getComputedStyle(ta);
    const m = el("div");
    for (const p of ["font", "lineHeight", "letterSpacing", "whiteSpace", "wordWrap", "overflowWrap", "tabSize", "padding", "boxSizing"]) m.style[p] = cs[p];
    Object.assign(m.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px", width: ta.clientWidth + "px", height: "auto" });
    m.textContent = ta.value.slice(0, off) + "\u200b";
    document.body.appendChild(m);
    const y = m.scrollHeight, lh = parseFloat(cs.lineHeight) || 20;
    m.remove();
    if (y - lh < ta.scrollTop || y > ta.scrollTop + ta.clientHeight) ta.scrollTop = Math.max(0, y - ta.clientHeight / 3);
  }

  docEl.addEventListener("input", e => {
    if (!S.editing) return;
    if (e.target.matches && e.target.matches("textarea.src")) {
      setLines(e.target.value.split("\n"));
      Reader.edited();
      return;
    }
    const cell = e.target.closest ? e.target.closest("[data-cell]") : null;
    const sec = cell && cell.closest("section.tbl");
    if (!sec) return;
    const [r, c] = cell.dataset.cell.split(",").map(Number);
    cellEdited(S.tables[+sec.dataset.t], r, c, readText(cell));
  });

  // Edit mode: Cmd+Option+1/2/3 opens the table under the caret in a pop-up.
  let popup = null;
  function openTable(view) {
    const ta = srcArea();
    if (!ta) return;
    reparse();
    const line = caretLine(ta);
    const t = S.tables.find(x => x.start <= line && line < x.end);
    if (!t) { announce(S.tables.length ? "Move into a table first." : "This document has no tables."); return; }
    const k = t.k;
    if (view === S.defaultView) delete S.tableViews[k]; else S.tableViews[k] = view;
    native({ type: "tableViews", map: S.tableViews });
    const dlg = el("dialog", { class: "tpop", "aria-label": `Table ${k + 1}` });
    const slot = el("div");
    const close = el("button", { type: "button" }, "Close");
    dlg.append(slot, close);
    docEl.appendChild(dlg);
    popup = { dlg, k, line: t.start };
    const sec = placeTable(k, slot);
    close.addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", () => closeTable(dlg));
    dlg.showModal();
    focusTable(sec, k);
    announce(`Table ${k + 1}, ${VIEW_NAMES[view]} view. Escape to close.`);
  }
  function closeTable(dlg) {
    if (!popup || popup.dlg !== dlg) return;
    const line = popup.line;
    popup = null;
    S.grids.forEach(g => { try { g.destroy(); } catch (_) {} });
    S.grids = [];
    dlg.remove();
    const ta = srcArea();
    if (!ta) return;
    ta.value = S.lines.join("\n");
    caretToLine(ta, line);
    Reader.edited();
  }

  // ---------- position ----------
  function anchorLine() {
    const ta = srcArea();
    if (ta) return caretLine(ta);
    const a = document.activeElement;
    let n = a && docEl.contains(a) ? a.closest("[data-b]") : null;
    if (!n) {
      const sel = window.getSelection();
      if (sel && sel.anchorNode && docEl.contains(sel.anchorNode)) {
        const e = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
        n = e && e.closest("[data-b]");
      }
    }
    if (!n) n = Array.from(docEl.querySelectorAll("[data-b]")).find(x => x.getBoundingClientRect().bottom > 0);
    if (!n) return 0;
    const leaf = S.leaves[+n.dataset.b];
    return leaf ? leaf.start : 0;
  }
  function restore(line) {
    const ta = srcArea();
    if (ta) { caretToLine(ta, line); return; }
    let best = null;
    for (const l of S.leaves) if (l.start <= line) best = l; else break;
    if (!best) best = S.leaves[0];
    if (!best) { docEl.focus(); return; }
    const e = docEl.querySelector(`[data-b="${best.idx}"]`);
    if (!e) { docEl.focus(); return; }
    Reader.caretAt(e);
  }

  docEl.addEventListener("focusin", e => {
    const s = e.target.closest && e.target.closest("section.tbl");
    if (s) S.lastTable = +s.dataset.t;
  });

  // ---------- reading and moving ----------
  // In view mode the whole document is one read-only text area. The screen reader
  // reads arrows, selection, capitals and positions itself; typing is blocked; NVDA's
  // single-letter keys (or Option+letter) move the caret by element. In edit mode
  // the same keys need Option and find their targets in the source text.
  // In both modes the app adds what a text area can't say, as queued speech after a
  // caret move: the structure entered or left (heading level, list item x of y,
  // block quote, code block, table), and in view mode the inline element entered
  // (link, bold...) after a character or word move.
  const Reader = (function () {
    const INLINE = [["a[href]", "link"], ["strong, b", "bold"], ["em, i", "italic"], ["code", "code"], ["s, del", "strikethrough"]];
    const QUICK = {
      h: ["h1, h2, h3, h4, h5, h6", "heading"], k: ["a[href]", "link"], l: ["ul, ol", "list"], i: ["li", "list item"],
      t: ["section.tbl", "table"], q: ["blockquote", "block quote"], g: ["img", "graphic"], x: ["input[type=checkbox]", "check box"]
    };
    for (let n = 1; n <= 6; n++) QUICK[n] = [`h${n}`, `heading level ${n}`];

    const say = (text, queued) => native(queued ? { type: "announce", text, queued: true } : { type: "announce", text });
    const sel = () => window.getSelection();
    const elOf = n => (n && n.nodeType === 1 ? n : n && n.parentElement);
    const within = (n, q) => { const e = elOf(n), m = e && e.closest(q); return m && docEl.contains(m) ? m : null; };
    let pending = null, pendingTimer = 0, lastInline = [];

    // ----- context: what the caret is inside -----
    // A context is a list of {id, say, out}, outermost first. Moving between two
    // positions says "out" for each entry left and "say" for each entry entered.
    let lastCtx = [];
    const itemSay = (i, n, depth, task) =>
      `list item ${i + 1} of ${n}${depth > 1 ? `, level ${depth}` : ""}${task === true ? ", checked" : task === false ? ", not checked" : ""}`;
    const codeSay = lang => `code block${lang ? ", " + lang : ""}`;

    function contextChange(ctx) {
      const now = new Set(ctx.map(c => c.id)), before = new Set(lastCtx.map(c => c.id));
      const parts = [];
      for (let k = lastCtx.length - 1; k >= 0; k--) if (!now.has(lastCtx[k].id) && lastCtx[k].out) parts.push(lastCtx[k].out);
      for (const c of ctx) if (!before.has(c.id) && c.say) parts.push(c.say);
      lastCtx = ctx;
      return parts;
    }

    // View mode: from the rendered elements around a node.
    function domContext(node) {
      const chain = [];
      for (let e = elOf(node); e && e !== docEl && docEl.contains(e); e = e.parentElement) chain.unshift(e);
      const out = [];
      let depth = 0;
      for (const x of chain) {
        const tag = x.tagName;
        if (tag === "BLOCKQUOTE") out.push({ id: x, say: "block quote", out: "out of block quote" });
        else if (tag === "UL" || tag === "OL") { depth++; out.push({ id: x, say: "", out: "out of list" }); }
        else if (tag === "LI") {
          const items = Array.from(x.parentElement.children).filter(c => c.tagName === "LI");
          const box = x.querySelector(":scope > input[type=checkbox]");
          out.push({ id: x, say: itemSay(items.indexOf(x), items.length, depth, box ? box.checked : null) });
        }
        else if (/^H[1-6]$/.test(tag)) out.push({ id: x, say: `heading level ${tag[1]}` });
        else if (tag === "PRE" && x.dataset.type === "code") out.push({ id: x, say: codeSay(x.dataset.lang), out: "out of code block" });
        else if (tag === "SECTION" && x.classList.contains("tbl")) out.push({ id: x, say: "", out: "out of table" });
      }
      return out;
    }

    // Edit mode: from the source, reparsed after every edit, so it is current while typing.
    let tree = null;
    const blocks = () => tree || (tree = MD.parse(S.lines.join("\n")).blocks);
    function srcContext(line) {
      const out = [];
      (function walk(list, depth) {
        for (const b of list) {
          if (line < b.start || line >= b.end) continue;
          if (b.type === "blockquote") { out.push({ id: "q" + b.start, say: "block quote", out: "out of block quote" }); walk(b.children, depth); }
          else if (b.type === "list") {
            out.push({ id: "l" + b.start, say: "", out: "out of list" });
            const i = b.items.findIndex(it => line >= it.start && line < it.end);
            if (i >= 0) {
              const it = b.items[i];
              out.push({ id: "i" + it.start, say: itemSay(i, b.items.length, depth + 1, it.task) });
              walk(it.children, depth + 1);
            }
          }
          else if (b.type === "heading") out.push({ id: "h" + b.start, say: `heading level ${b.level}` });
          else if (b.type === "code") out.push({ id: "c" + b.start, say: codeSay(b.lang), out: "out of code block" });
          else if (b.type === "table") out.push({ id: "t" + b.start, say: "table", out: "out of table" });
          return;
        }
      })(blocks(), 0);
      return out;
    }

    // Edit mode: the caret's source line and column, or null.
    function editPos() {
      const ta = srcArea();
      if (!ta || document.activeElement !== ta) return null;
      const off = ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd;
      const before = ta.value.slice(0, off).split("\n");
      return { line: before.length - 1, col: before[before.length - 1].length };
    }
    function editContext() { const p = editPos(); return p ? srcContext(p.line) : []; }

    // Called after every render.
    function setup() {
      tree = null;
      lastCtx = [];
      if (S.editing) { docEl.removeAttribute("contenteditable"); return; }
      docEl.setAttribute("contenteditable", "true");
      docEl.setAttribute("spellcheck", "false");
      docEl.setAttribute("autocorrect", "off");
      docEl.setAttribute("autocapitalize", "off");
      docEl.querySelectorAll("hr, input").forEach(e => e.setAttribute("contenteditable", "false"));
    }
    // Called after every edit: the structure may have changed, and the caret's
    // context is taken as known so the next move only reports real changes.
    function edited() { tree = null; lastCtx = editContext(); }

    function firstText(e) {
      const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT, {
        acceptNode: t => (/\S/.test(t.data) && !(t.parentElement && t.parentElement.closest(".thost, .tview"))) ? 1 : 3
      });
      return w.nextNode();
    }
    function caretAt(e) {
      if (document.activeElement !== docEl) docEl.focus({ preventScroll: true });
      const r = document.createRange();
      const t = e.matches("img, input, hr") ? null : firstText(e.matches("section.tbl") ? e.querySelector(".tinfo") : e);
      if (t) r.setStart(t, t.data.search(/\S/));
      else if (e.matches("input")) r.setStartAfter(e);
      else r.setStartBefore(e);
      r.collapse(true);
      const s = sel(); s.removeAllRanges(); s.addRange(r);
      (elOf(r.startContainer) || e).scrollIntoView({ block: "nearest" });
      lastInline = inlineKinds(t || e);
      lastCtx = domContext(t || e);
    }

    // Text node holding the character the caret just crossed (forward: before it; backward: after it).
    function crossed(fwd) {
      const s = sel();
      if (!s.rangeCount) return null;
      const n = s.focusNode, o = s.focusOffset;
      if (n.nodeType === 3 && (fwd ? o > 0 : o < n.length)) return n;
      const r = document.createRange(); r.setStart(n, o); r.collapse(true);
      const w = document.createTreeWalker(docEl, NodeFilter.SHOW_TEXT, { acceptNode: t => t.data.length ? 1 : 3 });
      let found = null;
      for (let t = w.nextNode(); t; t = w.nextNode()) {
        if (fwd) { if (r.comparePoint(t, 0) < 0) found = t; else break; }
        else if (r.comparePoint(t, t.length) > 0) return t;
      }
      return found;
    }
    function inlineKinds(n) {
      const e = elOf(n);
      return e ? INLINE.filter(([q]) => within(e, q)).map(([, name]) => name) : [];
    }

    const firstLine = e => ((e.innerText || e.textContent || "").trim().split("\n")[0] || "").trim();
    function describe(e) {
      const tag = e.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) return `heading level ${tag[1]}, ${firstLine(e)}`;
      if (tag === "a") return `link, ${e.textContent.trim()}`;
      if (tag === "ul" || tag === "ol") return `list with ${e.children.length} items, ${firstLine(e)}`;
      if (tag === "li") {
        const c = domContext(e).filter(x => x.id === e)[0];
        return `${c ? c.say : "list item"}, ${firstLine(e)}`;
      }
      if (tag === "section") return (e.querySelector(".tinfo") || e).textContent;
      if (tag === "blockquote") return `block quote, ${firstLine(e)}`;
      if (tag === "img") return `graphic, ${e.getAttribute("alt") || "no description"}`;
      if (tag === "input") return `check box, ${e.checked ? "checked" : "not checked"}, ${firstLine(e.closest("li") || e)}`;
      return firstLine(e);
    }

    function jump(key, back) {
      const [q, name] = QUICK[key];
      const s = sel();
      const node = s.rangeCount && docEl.contains(s.focusNode) ? s.focusNode : docEl;
      const off = node === docEl && !s.rangeCount ? 0 : s.focusOffset;
      const where = e => { const r = document.createRange(); r.selectNode(e); return r.comparePoint(node, off); };
      const list = Array.from(docEl.querySelectorAll(q)).filter(e => !e.closest(".thost"));
      let target = null;
      if (back) { for (const e of list) if (where(e) > 0) target = e; }
      else target = list.find(e => where(e) < 0) || null;
      if (!target) { say(`no ${back ? "previous" : "next"} ${name}`); return; }
      caretAt(target);
      say(describe(target));
    }

    // ----- edit mode jumps: targets are found in the source -----
    const lineText = n => (S.lines[n] || "").trim();
    const LINK_RE = /(?<!!)\[([^\]\n]+)\](?=[(\[])|<(https?:[^>\s]+)>|(?<![<(\w])(https?:\/\/[^\s)<>]+)/g;
    const IMG_RE = /!\[([^\]\n]*)\]/g;
    function srcTargets(key) {
      const out = [];
      const codeLines = new Set();
      (function walk(list, depth) {
        for (const b of list) {
          if (b.type === "code") for (let n = b.start; n < b.end; n++) codeLines.add(n);
          else if (b.type === "heading") {
            if (key === "h" || key === String(b.level)) out.push({ line: b.start, col: 0, say: `heading level ${b.level}, ${MD.plainOf(b.text)}` });
          }
          else if (b.type === "table") { if (key === "t") out.push({ line: b.start, col: 0, say: `table, ${b.header.length} columns, ${b.rows.length} rows` }); }
          else if (b.type === "blockquote") {
            if (key === "q") out.push({ line: b.start, col: 0, say: `block quote, ${lineText(b.start)}` });
            walk(b.children, depth);
          }
          else if (b.type === "list") {
            if (key === "l") out.push({ line: b.start, col: 0, say: `list with ${b.items.length} items, ${lineText(b.start)}` });
            b.items.forEach((it, i) => {
              if (key === "i") out.push({ line: it.start, col: 0, say: `${itemSay(i, b.items.length, depth + 1, it.task)}, ${lineText(it.start)}` });
              if (key === "x" && it.task !== null) out.push({ line: it.start, col: 0, say: `check box, ${it.task ? "checked" : "not checked"}, ${lineText(it.start)}` });
              walk(it.children, depth + 1);
            });
          }
        }
      })(blocks(), 0);
      if (key === "k" || key === "g") {
        const re = key === "g" ? IMG_RE : LINK_RE;
        S.lines.forEach((t, n) => {
          if (codeLines.has(n)) return;
          for (const m of t.matchAll(re)) {
            out.push({ line: n, col: m.index, say: key === "g" ? `graphic, ${m[1] || "no description"}` : `link, ${m[1] || m[2] || m[3]}` });
          }
        });
      }
      return out.sort((a, b) => a.line - b.line || a.col - b.col);
    }
    function editJump(key, back) {
      const name = QUICK[key][1];
      const cur = editPos() || { line: back ? Infinity : -1, col: 0 };
      const after = t => t.line > cur.line || (t.line === cur.line && t.col > cur.col);
      const list = srcTargets(key);
      let target = null;
      if (back) { for (const t of list) if (t.line < cur.line || (t.line === cur.line && t.col < cur.col)) target = t; }
      else target = list.find(after) || null;
      if (!target) { say(`no ${back ? "previous" : "next"} ${name}`); return; }
      caretToLine(srcArea(), target.line, target.col);
      say(target.say);
      lastCtx = srcContext(target.line);
    }

    function linkAt() {
      const s = sel();
      if (!s.rangeCount) return null;
      return within(s.focusNode, "a[href]") || within(crossed(false), "a[href]");
    }
    function openLink(a) {
      const href = a.getAttribute("href");
      if (!href.startsWith("#")) { native({ type: "openLink", url: a.href }); return; }
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch (_) { /* stray % */ }
      const h = MD.headingFor(S.leaves, id);
      const t = h && docEl.querySelector(`[data-b="${h.idx}"]`);
      if (t) { caretAt(t); say(describe(t)); } else say("link target not found");
    }

    // Escape from a table, or Shift+Tab out of it, comes back to its summary line.
    let returning = false;
    function backToTable(sec) { returning = true; try { caretAt(sec); } finally { returning = false; } say(describe(sec)); }

    // Caret moves in either mode: remember the kind of move; selectionchange reports what changed.
    window.addEventListener("keydown", e => {
      if (!/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(e.key)) return;
      const a = document.activeElement;
      if (S.editing) {
        // A text area's caret has moved once the key's default action has run.
        if (a && a.matches("textarea.src") && !e.shiftKey) setTimeout(() => { const parts = contextChange(editContext()); if (parts.length) say(parts.join(", "), true); }, 0);
        return;
      }
      if (a !== docEl) return;
      const line = /Up|Down/.test(e.key) && !(e.ctrlKey && /Arrow/.test(e.key));
      const chars = /^Arrow(Left|Right)$/.test(e.key) && !e.metaKey && !e.ctrlKey;
      pending = line || chars ? { line, fwd: /Right|Down/.test(e.key), ext: e.shiftKey } : null;
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => { pending = null; }, 400);
    }, true);

    window.addEventListener("keydown", e => {
      if (e.defaultPrevented) return;
      const m = /^Key([A-Z])$/.exec(e.code) || /^Digit([1-6])$/.exec(e.code);
      const key = m && m[1].toLowerCase();
      if (S.editing) {
        // Option+letter: in a text field plain letters type.
        if (!e.altKey || e.metaKey || e.ctrlKey || !key || !QUICK[key]) return;
        if (document.activeElement !== srcArea()) return;
        e.preventDefault();
        editJump(key, e.shiftKey);
        return;
      }
      const a = document.activeElement;
      if (e.key === "Escape" && a && a !== docEl) {
        const sec = a.closest && a.closest("section.tbl");
        if (sec && docEl.contains(sec)) { e.preventDefault(); backToTable(sec); }
        return;
      }
      if (a !== docEl) return;
      if (/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(e.key)) return;
      if (e.metaKey || e.ctrlKey) return;
      const s = sel();
      if (e.key === "Tab" && !e.shiftKey && !e.altKey) {
        const sec = s.rangeCount && within(s.focusNode, "section.tbl");
        if (sec) { e.preventDefault(); focusTable(sec, +sec.dataset.t); }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const link = !e.altKey && !e.shiftKey && linkAt();
        if (link) openLink(link);
        return;
      }
      if (key && QUICK[key]) { e.preventDefault(); jump(key, e.shiftKey); }
    });

    document.addEventListener("selectionchange", () => {
      const p = pending;
      if (!p) return;
      pending = null;
      const speak = parts => { if (parts.length && !p.ext) say(parts.join(", "), true); };
      if (document.activeElement !== docEl) return;
      const s = sel();
      if (!s.rangeCount || !docEl.contains(s.focusNode)) return;
      const ctx = contextChange(domContext(s.focusNode));
      if (p.line) { lastInline = inlineKinds(crossed(false)); speak(ctx); return; }
      const kinds = inlineKinds(crossed(p.fwd));
      const entered = kinds.filter(k => !lastInline.includes(k));
      lastInline = kinds;
      speak(ctx.concat(entered));
    });

    // The document is read-only outside edit mode.
    docEl.addEventListener("beforeinput", e => { if (!S.editing) e.preventDefault(); });
    ["paste", "drop", "cut"].forEach(t => docEl.addEventListener(t, e => { if (!S.editing) e.preventDefault(); }));

    docEl.addEventListener("focusin", e => {
      if (returning || S.editing || e.target !== docEl) return;
      const from = e.relatedTarget, sec = from && from.closest && from.closest("section.tbl");
      if (sec && docEl.contains(sec)) setTimeout(() => backToTable(sec), 0);
    });

    return { setup, caretAt, edited, openLink };
  })();

  // ---------- links ----------
  docEl.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || S.editing) return;
    e.preventDefault();
    Reader.openLink(a);
  });

  // ---------- commands ----------
  function command(name) {
    commitOpenCell();
    if (name === "toggleEdit") {
      const line = anchorLine();
      if (!S.editing) { S.symbolsBeforeEdit = S.symbols; S.symbols = true; S.editing = true; }
      else { S.editing = false; S.symbols = S.symbolsBeforeEdit; }
      render(line);
      announce(S.editing ? "Editing on." : "Editing off.");
    } else if (name === "toggleSymbols") {
      if (S.editing) { announce("Symbols stay shown while editing."); return; }
      const line = anchorLine();
      S.symbols = !S.symbols;
      native({ type: "prefs", defaultView: S.defaultView, symbols: S.symbols });
      render(line);
      announce(S.symbols ? "Symbols shown." : "Symbols hidden.");
    } else if (name === "save") {
      if (S.loaded) native({ type: "save", text: fileText() });
    } else if (name.startsWith("table:")) {
      const view = name.slice(6);
      if (!S.editing) setTableView(currentTable(), view);
      else if (popup) setTableView(popup.k, view);
      else openTable(view);
    } else if (name.startsWith("default:")) {
      setDefaultView(name.slice(8));
    }
  }

  window.addEventListener("keydown", e => {
    if (!e.metaKey || e.ctrlKey) return;
    let cmd = null;
    const c = e.code;
    if (c === "KeyW" || c === "KeyQ") commitOpenCell(); // the app handles these keys
    if (!e.altKey && !e.shiftKey && c === "KeyE") cmd = "toggleEdit";
    else if (!e.altKey && e.shiftKey && c === "KeyM") cmd = "toggleSymbols";
    else if (!e.altKey && !e.shiftKey && c === "KeyS") cmd = "save";
    else if (e.altKey && /^Digit[123]$/.test(c)) cmd = (e.shiftKey ? "default:" : "table:") + VIEWS[+c.slice(5) - 1];
    if (!cmd) return;
    e.preventDefault();
    e.stopPropagation();
    command(cmd);
  }, true);

  // ---------- init ----------
  function init(o) {
    const p = MD.parse(o.text || "");
    S.lines = p.lines; S.eols = p.eols; S.eol = p.eol; S.loaded = true;
    S.filename = o.filename || "";
    S.baseURL = o.baseURL || "";
    S.symbolsBeforeEdit = !!o.symbols;
    S.symbols = S.editing || !!o.symbols; // editing (Revert to Saved keeps it on) always shows symbols
    if (VIEWS.includes(o.defaultView)) S.defaultView = o.defaultView;
    S.tableViews = {};
    if (o.tableViews) for (const k in o.tableViews) if (VIEWS.includes(o.tableViews[k])) S.tableViews[k] = o.tableViews[k];
    document.title = S.filename;
    docEl.setAttribute("aria-label", S.filename || "Document");
    render(0);
  }

  window.App = { init, command, commitOpenCell, getText: fileText, state: () => ({ editing: S.editing, symbols: S.symbols, defaultView: S.defaultView }) };
  native({ type: "ready" });
})();
