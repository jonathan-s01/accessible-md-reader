/*
 * app.js - MD Reader document view.
 *
 * Source of truth is S.lines (the file's lines). Every rendered leaf block and
 * table knows its line range, so an edit replaces just those lines. Re-rendering
 * (edit or symbol toggles) always reparses S.lines.
 *
 * Commands (handled here so they work even when focus is in the grid):
 *   Cmd+E               editing on/off (editing forces symbols shown)
 *   Cmd+Shift+M         symbols shown/hidden
 *   Cmd+Option+1/2/3    current table: normal / linear / grid
 *   Cmd+Option+Shift+1/2/3  default table view
 *   Cmd+S               save
 */
(function () {
  "use strict";

  const VIEWS = ["normal", "linear", "grid"];
  const VIEW_NAMES = { normal: "table", linear: "linear", grid: "grid" };
  // Linear view: which rows get "Header: " labels. "firstRow" | "everyRow" | "none"
  const LINEAR_LABELS = "firstRow";

  const S = {
    lines: [""], eol: "\n", editing: false, symbols: false, symbolsBeforeEdit: false,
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
  function render(anchor) {
    S.grids.forEach(g => { try { g.destroy(); } catch (_) {} });
    S.grids = [];
    const parsed = MD.parse(S.lines.join("\n"));
    S.lines = parsed.lines;
    S.leaves = MD.leaves(parsed.blocks);
    S.leaves.forEach((l, i) => { l.idx = i; });
    S.tables = S.leaves.filter(l => l.type === "table");
    S.tables.forEach((t, k) => { t.k = k; });

    docEl.classList.toggle("symbols", S.symbols);
    docEl.classList.toggle("editing", S.editing);
    docEl.innerHTML = blocksHTML(parsed.blocks);
    docEl.querySelectorAll(".tbl-slot").forEach(slot => placeTable(+slot.dataset.t, slot));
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
    const base = `data-b="${b.idx}" data-line="${b.start}"`;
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
    if (S.symbols) e.textContent = raw; else e.innerHTML = inl(raw);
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
    const label = c => S.symbols ? t.header[c] : MD.plainOf(t.header[c]);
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
    const val = v => S.symbols ? v : MD.plainOf(v);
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
  function changed() { native({ type: "changed", text: S.lines.join(S.eol) }); }

  function cellEdited(t, r, c, value) {
    value = value.replace(/\r?\n/g, " ").trim();
    if (r === -1) t.header[c] = value; else if (t.rows[r]) t.rows[r][c] = value; else return;
    MD.spliceLeaf(S.lines, S.leaves, t, MD.tableToLines(t));
    changed();
  }

  docEl.addEventListener("input", e => {
    if (!S.editing) return;
    const target = e.target.closest ? e.target.closest("[data-b],[data-cell]") : null;
    if (!target) return;
    if (target.dataset.cell != null && target.closest("section.tbl")) {
      const k = +target.closest("section.tbl").dataset.t;
      const [r, c] = target.dataset.cell.split(",").map(Number);
      cellEdited(S.tables[k], r, c, readText(target));
      return;
    }
    const leaf = S.leaves[+target.dataset.b];
    if (!leaf || leaf.type === "table") return;
    MD.spliceLeaf(S.lines, S.leaves, leaf, readText(target).split("\n"));
    changed();
  });

  // Moving past the start/end of one editable block continues into the next.
  function caretEdge(elm) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    const before = document.createRange(); before.selectNodeContents(elm); before.setEnd(r.startContainer, r.startOffset);
    const after = document.createRange(); after.selectNodeContents(elm); after.setStart(r.endContainer, r.endOffset);
    return { atStart: before.toString().length === 0, atEnd: after.toString().replace(/\n$/, "").length === 0 };
  }
  function placeCaret(elm, atEnd) {
    elm.focus();
    const sel = window.getSelection(), r = document.createRange();
    r.selectNodeContents(elm); r.collapse(!atEnd);
    sel.removeAllRanges(); sel.addRange(r);
  }
  docEl.addEventListener("keydown", e => {
    if (!S.editing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const cur = e.target;
    if (!cur.isContentEditable || cur.closest(".thost .agrid, [role=application]")) return;
    const isBlock = cur.classList.contains("blk");
    const fwd = e.key === "ArrowRight" || (isBlock && e.key === "ArrowDown");
    const back = e.key === "ArrowLeft" || (isBlock && e.key === "ArrowUp");
    if (!fwd && !back) return;
    const edge = caretEdge(cur);
    if (!edge || (fwd && !edge.atEnd) || (back && !edge.atStart)) return;
    const all = Array.from(docEl.querySelectorAll('[contenteditable="plaintext-only"]'));
    const next = all[all.indexOf(cur) + (fwd ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    placeCaret(next, back);
  });

  // ---------- position ----------
  function anchorLine() {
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
    let best = null;
    for (const l of S.leaves) if (l.start <= line) best = l; else break;
    if (!best) best = S.leaves[0];
    if (!best) { docEl.focus(); return; }
    const e = docEl.querySelector(`[data-b="${best.idx}"]`);
    if (!e) { docEl.focus(); return; }
    if (!S.editing) { Reader.caretAt(e); return; }
    if (e.tabIndex < 0 && !e.isContentEditable && !e.hasAttribute("tabindex")) e.tabIndex = -1;
    e.focus();
    e.scrollIntoView({ block: "nearest" });
  }

  docEl.addEventListener("focusin", e => {
    const s = e.target.closest && e.target.closest("section.tbl");
    if (s) S.lastTable = +s.dataset.t;
  });

  // ---------- reading (view mode) ----------
  // In view mode the whole document is one read-only text area. The screen reader
  // reads arrows, selection, capitals and positions itself; typing is blocked; NVDA's
  // single-letter keys move the caret by element. The app only adds what a text area
  // can't say: the heading level after a line move, and the element entered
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

    // Called after every render.
    function setup() {
      if (S.editing) { docEl.removeAttribute("contenteditable"); return; }
      docEl.setAttribute("contenteditable", "true");
      docEl.setAttribute("spellcheck", "false");
      docEl.setAttribute("autocorrect", "off");
      docEl.setAttribute("autocapitalize", "off");
      docEl.querySelectorAll("hr, input").forEach(e => e.setAttribute("contenteditable", "false"));
    }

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
      const box = e.querySelector && e.querySelector(":scope > input[type=checkbox]");
      const task = box ? (box.checked ? "checked, " : "not checked, ") : "";
      if (/^h[1-6]$/.test(tag)) return `heading level ${tag[1]}, ${firstLine(e)}`;
      if (tag === "a") return `link, ${e.textContent.trim()}`;
      if (tag === "ul" || tag === "ol") return `list with ${e.children.length} items, ${firstLine(e)}`;
      if (tag === "li") return task + firstLine(e);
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

    function linkAt() {
      const s = sel();
      if (!s.rangeCount) return null;
      return within(s.focusNode, "a[href]") || within(crossed(false), "a[href]");
    }
    function openLink(a) {
      const href = a.getAttribute("href");
      if (!href.startsWith("#")) { native({ type: "openLink", url: a.href }); return; }
      const t = document.getElementById(decodeURIComponent(href.slice(1)));
      if (t && docEl.contains(t)) { caretAt(t); say(describe(t)); } else say("link target not found");
    }

    // Escape from a table, or Shift+Tab out of it, comes back to its summary line.
    let returning = false;
    function backToTable(sec) { returning = true; try { caretAt(sec); } finally { returning = false; } say(describe(sec)); }

    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || S.editing) return;
      const a = document.activeElement;
      if (e.key === "Escape" && a && a !== docEl) {
        const sec = a.closest && a.closest("section.tbl");
        if (sec && docEl.contains(sec)) { e.preventDefault(); backToTable(sec); }
        return;
      }
      if (a !== docEl) return;
      if (/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(e.key)) {
        const line = /Up|Down/.test(e.key) && !(e.ctrlKey && /Arrow/.test(e.key));
        const chars = /^Arrow(Left|Right)$/.test(e.key) && !e.metaKey && !e.ctrlKey;
        pending = line || chars ? { line, fwd: /Right|Down/.test(e.key), ext: e.shiftKey } : null;
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => { pending = null; }, 400);
        return;
      }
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
      if (e.altKey) return;
      const m = /^Key([A-Z])$/.exec(e.code) || /^Digit([1-6])$/.exec(e.code);
      const key = m && m[1].toLowerCase();
      if (key && QUICK[key]) { e.preventDefault(); jump(key, e.shiftKey); }
    });

    document.addEventListener("selectionchange", () => {
      const p = pending;
      if (!p || S.editing || document.activeElement !== docEl) return;
      pending = null;
      const s = sel();
      if (!s.rangeCount || !docEl.contains(s.focusNode)) return;
      if (p.line) {
        lastInline = inlineKinds(crossed(false));
        const h = within(s.focusNode, "h1, h2, h3, h4, h5, h6");
        if (h && !p.ext) say(`heading level ${h.tagName[1]}`, true);
        return;
      }
      const kinds = inlineKinds(crossed(p.fwd));
      const entered = kinds.filter(k => !lastInline.includes(k));
      lastInline = kinds;
      if (entered.length && !p.ext) say(entered.join(", "), true);
    });

    // The document is read-only outside edit mode.
    docEl.addEventListener("beforeinput", e => { if (!S.editing) e.preventDefault(); });
    ["paste", "drop", "cut"].forEach(t => docEl.addEventListener(t, e => { if (!S.editing) e.preventDefault(); }));

    docEl.addEventListener("focusin", e => {
      if (returning || S.editing || e.target !== docEl) return;
      const from = e.relatedTarget, sec = from && from.closest && from.closest("section.tbl");
      if (sec && docEl.contains(sec)) setTimeout(() => backToTable(sec), 0);
    });

    return { setup, caretAt };
  })();

  // ---------- links ----------
  docEl.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || S.editing) return;
    const href = a.getAttribute("href");
    if (href.startsWith("#")) return;
    e.preventDefault();
    native({ type: "openLink", url: a.href });
  });

  // ---------- commands ----------
  function command(name) {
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
      native({ type: "save", text: S.lines.join(S.eol) });
    } else if (name.startsWith("table:")) {
      setTableView(currentTable(), name.slice(6));
    } else if (name.startsWith("default:")) {
      setDefaultView(name.slice(8));
    }
  }

  window.addEventListener("keydown", e => {
    if (!e.metaKey || e.ctrlKey) return;
    let cmd = null;
    const c = e.code;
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
    S.lines = p.lines; S.eol = p.eol;
    S.filename = o.filename || "";
    S.baseURL = o.baseURL || "";
    S.symbols = !!o.symbols;
    if (VIEWS.includes(o.defaultView)) S.defaultView = o.defaultView;
    S.tableViews = {};
    if (o.tableViews) for (const k in o.tableViews) if (VIEWS.includes(o.tableViews[k])) S.tableViews[k] = o.tableViews[k];
    document.title = S.filename;
    docEl.setAttribute("aria-label", S.filename || "Document");
    render(0);
  }

  window.App = { init, command, getText: () => S.lines.join(S.eol), state: () => ({ editing: S.editing, symbols: S.symbols, defaultView: S.defaultView }) };
  native({ type: "ready" });
})();
