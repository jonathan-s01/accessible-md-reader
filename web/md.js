/*
 * md.js - Markdown layer for MD Reader, built on markdown-it 14 (vendored in
 * vendor/markdown-it/, because the page's CSP blocks remote scripts).
 *
 * Editing writes straight back into the source, so every leaf block must know
 * exactly which source lines it came from. parse() walks markdown-it's block
 * tokens and records that (start inclusive, end exclusive, 0-based, from
 * token.map) for every block. Tables are the exception to "use markdown-it's
 * output": only their line range comes from markdown-it; cells are split from
 * the source lines so \| escapes survive a round trip.
 *
 * Two markdown-it instances are used because `html` is a single switch:
 *   block  - html:true, so raw HTML blocks are recognised as blocks (and then
 *            shown as text, never rendered). Its inline output is never used.
 *   inline - html:false, linkify, used for everything that is rendered.
 *
 * Works in the browser (window.MD, after window.markdownit) and in Node.
 */
(function (root) {
  "use strict";

  const markdownit = typeof module === "object" && module.exports
    ? require("./vendor/markdown-it/markdown-it.min.js")
    : root.markdownit;

  const allowAll = () => true; // unsafe schemes are neutralised at render time (see safeUrl)

  const blockMd = markdownit({ html: true, linkify: false, typographer: false });
  blockMd.validateLink = allowAll;
  blockMd.core.ruler.disable(["inline", "linkify", "replacements", "smartquotes", "text_join"], true);
  // Report reference definitions as tokens, so their lines stay visible and editable.
  {
    const rules = blockMd.block.ruler.__rules__;
    const refRule = rules[blockMd.block.ruler.__find__("reference")].fn;
    blockMd.block.ruler.at("reference", (state, startLine, endLine, silent) => {
      const ok = refRule(state, startLine, endLine, silent);
      if (ok && !silent) {
        const t = state.push("reference_def", "", 0);
        t.map = [startLine, state.line];
        t.block = true;
      }
      return ok;
    });
  }

  const inlineMd = markdownit({ html: false, linkify: true, typographer: false, breaks: true });
  inlineMd.validateLink = allowAll;
  // Fuzzy matching would turn file names such as README.md into links (.md is a TLD).
  inlineMd.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  inlineMd.linkify.add("//", null);

  // ---------- helpers ----------
  const RE = {
    blank: /^[ \t]*$/,
    delim: /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
  };

  // Lines, the ending of each one (the last has ""), and the most common ending.
  // A lone CR ends a line too, as it does for markdown-it and a text area.
  function splitLines(text) {
    const parts = text.split(/(\r\n|\n|\r)/);
    const lines = [], eols = [], count = { "\n": 0, "\r\n": 0, "\r": 0 };
    for (let i = 0; i < parts.length; i += 2) {
      const e = parts[i + 1] || "";
      lines.push(parts[i]); eols.push(e);
      if (e) count[e]++;
    }
    const eol = Object.keys(count).reduce((a, b) => count[b] > count[a] ? b : a);
    return { lines, eols, eol };
  }

  function joinLines(lines, eols) {
    let s = "";
    for (let i = 0; i < lines.length; i++) s += lines[i] + eols[i];
    return s;
  }

  // Line endings after an edit: unchanged lines keep theirs, new ones get `eol`.
  function carryEols(oldLines, oldEols, newLines, eol) {
    const a = oldLines.length, b = newLines.length, min = Math.min(a, b);
    let head = 0, tail = 0;
    while (head < min && oldLines[head] === newLines[head]) head++;
    while (tail < min - head && oldLines[a - 1 - tail] === newLines[b - 1 - tail]) tail++;
    const out = newLines.map((_, i) => {
      const from = i < head || a === b ? i : i >= b - tail ? i - b + a : -1;
      return (from >= 0 && oldEols[from]) || eol;
    });
    out[b - 1] = "";
    return out;
  }

  // Split a table row on unescaped pipes. Returns raw cell sources (escapes kept).
  // A pipe inside `code` also splits, as in GFM, unless that gives more than `cols` cells.
  function splitRow(line, cols) {
    const plain = splitCells(line, false);
    if (!cols || plain.length <= cols) return plain;
    const aware = splitCells(line, true);
    return aware.length >= cols ? aware : plain;
  }

  function splitCells(line, codeAware) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const cells = [];
    let cur = "", inCode = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\" && s[i + 1] === "|") { cur += "\\|"; i++; continue; }
      if (codeAware && ch === "`") inCode = inCode ? 0 : 1;
      if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseAlign(line) {
    return splitRow(line).map(c => {
      const l = c.startsWith(":"), r = c.endsWith(":");
      return l && r ? "center" : r ? "right" : l ? "left" : "";
    });
  }

  // ---------- block parser ----------
  // Whole-document reference definitions, used when rendering each block's text.
  let docEnv = {};

  function parse(text) {
    const { lines, eols, eol } = splitLines(text);
    const env = {};
    const tokens = blockMd.parse(lines.join("\n"), env);
    docEnv = env;
    return { lines, eols, eol, blocks: buildBlocks(tokens, lines) };
  }

  function buildBlocks(tokens, lines) {
    let i = 0;

    const isBlank = n => RE.blank.test(lines[n] || "");
    const trimEnd = (start, end) => { while (end - 1 > start && isBlank(end - 1)) end--; return end; };
    const leaf = (type, map, extra) =>
      Object.assign({ type, leaf: true, start: map[0], end: trimEnd(map[0], map[1]) }, extra);
    const noNewline = s => s.replace(/\n$/, "");

    function tableNode(map) {
      const start = map[0], end = trimEnd(start, map[1]);
      const first = lines[start], delim = lines[start + 1];
      // The delimiter row never carries a list marker, so it gives the prefix for every row.
      const prefix = /^(?:[ \t]*>)*[ \t]*/.exec(delim)[0];
      const firstPrefix = /^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)*[ \t]*/.exec(first)[0];
      const align = parseAlign(delim.slice(prefix.length));
      const header = splitRow(first.slice(firstPrefix.length), align.length);
      while (align.length < header.length) align.push("");
      align.length = header.length;
      const rows = [], extras = []; // extras: cells past the last column, never shown but written back
      for (let n = start + 2; n < end; n++) {
        const r = splitRow(lines[n].replace(/^(?:[ \t]*>)*/, ""), header.length);
        extras.push(r.slice(header.length));
        while (r.length < header.length) r.push("");
        r.length = header.length;
        rows.push(r);
      }
      const node = leaf("table", [start, end], { header, align, rows, extras, prefix });
      if (firstPrefix !== prefix) node.firstPrefix = firstPrefix;
      return node;
    }

    function listNode(open) {
      const ordered = open.type === "ordered_list_open";
      const levelOfParagraphs = open.level + 2;
      const from = i;
      const startAttr = ordered ? open.attrGet("start") : null; // 0 is a valid start
      const list = {
        type: "list", ordered, startNum: ordered ? (startAttr != null ? parseInt(startAttr, 10) : 1) : null,
        loose: false, items: [], start: open.map[0], end: open.map[0]
      };
      i++;
      while (i < tokens.length && tokens[i].type === "list_item_open") {
        const io = tokens[i];
        i++;
        const children = blocks();
        i++; // list_item_close
        let task = null;
        const p = children[0];
        if (p && p.type === "paragraph") {
          const tm = /^\[([ xX])\][ \t]+/.exec(p.text);
          if (tm) { task = tm[1] !== " "; p.text = p.text.slice(tm[0].length); }
        }
        list.items.push({ type: "item", task, start: io.map[0], end: trimEnd(io.map[0], io.map[1]), children });
      }
      for (let k = from; k < i; k++) {
        if (tokens[k].type === "paragraph_open" && tokens[k].level === levelOfParagraphs && !tokens[k].hidden) list.loose = true;
      }
      i++; // list close
      list.end = list.items.length ? list.items[list.items.length - 1].end : list.start + 1;
      return list;
    }

    function blocks() {
      const out = [];
      while (i < tokens.length) {
        const t = tokens[i];
        if (t.type.endsWith("_close")) return out; // the caller's container
        switch (t.type) {
          case "heading_open":
            out.push(leaf("heading", t.map, { level: parseInt(t.tag.slice(1), 10), text: tokens[i + 1].content }));
            i += 3; break;
          case "paragraph_open":
            out.push(leaf("paragraph", t.map, { text: tokens[i + 1].content }));
            i += 3; break;
          case "fence":
            out.push(leaf("code", t.map, { lang: t.info.trim().split(/\s+/)[0] || "", text: noNewline(t.content) }));
            i++; break;
          case "code_block":
            out.push(leaf("code", t.map, { lang: "", text: noNewline(t.content) }));
            i++; break;
          case "html_block":
            out.push(leaf("html", t.map, { text: noNewline(t.content) }));
            i++; break;
          case "hr":
            out.push(leaf("hr", t.map, {}));
            i++; break;
          case "reference_def":
            out.push(leaf("refdef", t.map, { text: lines.slice(t.map[0], t.map[1]).join("\n") }));
            i++; break;
          case "table_open":
            out.push(tableNode(t.map));
            while (i < tokens.length && tokens[i].type !== "table_close") i++;
            i++; break;
          case "blockquote_open": {
            i++;
            const children = blocks();
            i++; // blockquote_close
            out.push({ type: "blockquote", start: t.map[0], end: trimEnd(t.map[0], t.map[1]), children });
            break;
          }
          case "bullet_list_open":
          case "ordered_list_open":
            out.push(listNode(t));
            break;
          default:
            i++;
        }
      }
      return out;
    }

    return blocks();
  }

  // Leaves in document order (headings, paragraphs, code, hr, html, tables).
  function leaves(blocks, acc) {
    acc = acc || [];
    for (const b of blocks) {
      if (b.leaf) acc.push(b);
      else if (b.type === "list") b.items.forEach(it => leaves(it.children, acc));
      else if (b.children) leaves(b.children, acc);
    }
    return acc;
  }

  // ---------- inline ----------
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function safeUrl(u, resolve) {
    if (/^[\s\u0000-\u001f]*(javascript|vbscript|data):/i.test(u) && !/^\s*data:image\//i.test(u)) return "#";
    return resolve ? resolve(u) : u;
  }

  function sanitizeAttr(token, name, resolve) {
    const k = token.attrIndex(name);
    if (k >= 0) token.attrs[k][1] = safeUrl(token.attrs[k][1], resolve);
  }

  {
    const r = inlineMd.renderer.rules;
    const linkOpen = r.link_open || ((tokens, idx, o, e, self) => self.renderToken(tokens, idx, o));
    const image = r.image;
    r.link_open = (tokens, idx, options, env, self) => {
      sanitizeAttr(tokens[idx], "href", env.resolve);
      return linkOpen(tokens, idx, options, env, self);
    };
    r.image = (tokens, idx, options, env, self) => {
      sanitizeAttr(tokens[idx], "src", env.resolve);
      return image(tokens, idx, options, env, self);
    };
  }

  // Each call sees the document's reference definitions through the prototype.
  function envFor(opts) {
    const env = Object.create(docEnv);
    env.resolve = opts && opts.resolve;
    return env;
  }

  // opts.resolve(url) -> url (for relative links/images)
  function inline(src, opts) {
    return inlineMd.renderInline(String(src), envFor(opts));
  }

  function textOf(children) {
    let s = "";
    for (const t of children) {
      if (t.type === "text" || t.type === "text_special" || t.type === "code_inline") s += t.content;
      else if (t.type === "softbreak" || t.type === "hardbreak") s += " ";
      else if (t.type === "image") s += textOf(t.children || []);
    }
    return s;
  }

  // Plain text of inline markdown (for grid cells and labels with symbols hidden).
  function plainOf(src) {
    const toks = inlineMd.parseInline(String(src), envFor());
    return toks.length ? textOf(toks[0].children || []) : "";
  }

  // Inline source of a table cell: \| is a plain pipe, even inside code.
  function cellSource(raw) { return String(raw).replace(/\\\|/g, "|"); }

  // The heading a "#fragment" link points to, by GitHub's naming rule.
  function headingFor(allLeaves, id) {
    const seen = new Set();
    for (const h of allLeaves) {
      if (h.type !== "heading") continue;
      const base = plainOf(h.text).trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replace(/ /g, "-");
      let slug = base;
      for (let n = 1; seen.has(slug); n++) slug = `${base}-${n}`;
      seen.add(slug);
      if (slug === id.toLowerCase()) return h;
    }
    return null;
  }

  // ---------- writing back ----------
  // Escape bare pipes typed into a table cell; keep existing \| escapes.
  function escapeCell(v) {
    return String(v).replace(/\r?\n/g, " ").replace(/(^|[^\\])\|/g, "$1\\|").replace(/(^|[^\\])\|/g, "$1\\|").trim();
  }

  // The header row keeps its own prefix when it sits on a list-item marker line ("- | a |").
  function tableToLines(node) {
    const p = node.prefix || "";
    const row = (cells, pre) => pre + "| " + cells.map(escapeCell).join(" | ") + " |";
    const delim = p + "| " + node.align.map(a => a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---").join(" | ") + " |";
    return [row(node.header, node.firstPrefix != null ? node.firstPrefix : p), delim].concat(node.rows.map((r, i) => row(r.concat((node.extras && node.extras[i]) || []), p)));
  }

  // Replace a leaf's source lines; shifts later leaves. Returns line delta.
  function spliceLeaf(lines, allLeaves, leafNode, newLines) {
    const oldLen = leafNode.end - leafNode.start;
    lines.splice(leafNode.start, oldLen, ...newLines);
    const delta = newLines.length - oldLen;
    const oldEnd = leafNode.end;
    leafNode.end = leafNode.start + newLines.length;
    if (delta) for (const o of allLeaves) if (o !== leafNode && o.start >= oldEnd) { o.start += delta; o.end += delta; }
    return delta;
  }

  const api = { parse, joinLines, carryEols, cellSource, headingFor, leaves, inline, plainOf, splitRow, tableToLines, spliceLeaf, escapeCell, esc };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MD = api;
})(typeof window !== "undefined" ? window : globalThis);
