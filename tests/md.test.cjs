const test = require("node:test");
const assert = require("node:assert");
const MD = require("../web/md.js");

const doc = [
  "# Title",                 //0
  "",                        //1
  "Some *em* and **strong** text",  //2
  "continued line.",         //3
  "",                        //4
  "Setext H2",               //5
  "---------",               //6
  "",                        //7
  "- item one",              //8
  "- [x] done task",         //9
  "  - nested",              //10
  "",                        //11
  "> quote line",            //12
  "> | a | b |",             //13
  "> |---|:-:|",             //14
  "> | 1 | 2 \\| x |",       //15
  "",                        //16
  "```js",                   //17
  "let x = 1;",              //18
  "```",                     //19
  "",                        //20
  "| Name | Role |",          //21
  "| --- | ---: |",           //22
  "| Ada | Analyst |",        //23
  "| Bo | `a|b` |",           //24
  "",                         //25
  "***",                      //26
  "1. first",                 //27
  "2. second",                //28
  ""
].join("\n");

test("block structure and line maps", () => {
  const p = MD.parse(doc);
  const lv = MD.leaves(p.blocks);
  const sum = lv.map(b => `${b.type}${b.level||""}:${b.start}-${b.end}`);
  assert.deepStrictEqual(sum, [
    "heading1:0-1", "paragraph:2-4", "heading2:5-7",
    "paragraph:8-9", "paragraph:9-10", "paragraph:10-11",
    "paragraph:12-13", "table:13-16",
    "code:17-20", "table:21-25", "hr:26-27",
    "paragraph:27-28", "paragraph:28-29"
  ]);
  const list = p.blocks.find(b => b.type === "list");
  assert.strictEqual(list.items[1].task, true);
  assert.strictEqual(list.items[1].children[0].text, "done task");
  assert.strictEqual(list.items[1].children[1].type, "list");
});

test("tables: cells, escapes, alignment, prefix", () => {
  const lv = MD.leaves(MD.parse(doc).blocks);
  const q = lv[7], t = lv[9];
  assert.deepStrictEqual(q.header, ["a", "b"]);
  assert.deepStrictEqual(q.rows, [["1", "2 \\| x"]]);
  assert.deepStrictEqual(q.align, ["", "center"]);
  assert.strictEqual(q.prefix, "> ");
  assert.deepStrictEqual(t.rows[1], ["Bo", "`a|b`"]);
  assert.deepStrictEqual(t.align, ["", "right"]);
  assert.deepStrictEqual(MD.tableToLines(q), ["> | a | b |", "> | --- | :---: |", "> | 1 | 2 \\| x |"]);
});

test("splice edit shifts later leaves and round-trips", () => {
  const p = MD.parse(doc);
  const lv = MD.leaves(p.blocks);
  MD.spliceLeaf(p.lines, lv, lv[1], ["One line now, plus a word."]);
  assert.strictEqual(lv[2].start, 4);
  const t = lv[9];
  t.rows[0][1] = "Lead | analyst";
  MD.spliceLeaf(p.lines, lv, t, MD.tableToLines(t));
  const out = p.lines.join(p.eol);
  assert.ok(out.includes("| Ada | Lead \\| analyst |"));
  assert.ok(out.includes("One line now, plus a word.\n\nSetext H2"));
  const again = MD.leaves(MD.parse(out).blocks);
  assert.strictEqual(again.length, lv.length);
  assert.ok(out.endsWith("2. second\n"));
});

test("CRLF preserved", () => {
  const p = MD.parse("a\r\nb\r\n");
  assert.strictEqual(p.eol, "\r\n");
  assert.strictEqual(p.lines.join(p.eol), "a\r\nb\r\n");
});

test("inline rendering", () => {
  assert.strictEqual(MD.inline("a *b* **c** `d*e*` ~~f~~"), "a <em>b</em> <strong>c</strong> <code>d*e*</code> <s>f</s>");
  assert.strictEqual(MD.inline("[x](http://a.com \"T\")"), '<a href="http://a.com" title="T">x</a>');
  assert.strictEqual(MD.inline("<script>"), "&lt;script&gt;");
  assert.strictEqual(MD.inline("[x](javascript:alert(1))").includes("javascript"), false);
  assert.strictEqual(MD.plainOf("**Bold** [link](u) 2 \\| 3"), "Bold link 2 | 3");
  assert.strictEqual(MD.inline("snake_case_word"), "snake_case_word");
});

test("paragraph interrupted by heading and fence; lazy quote", () => {
  const lv = MD.leaves(MD.parse("para\n# H\n> q\nlazy\n\ntext\n~~~\ncode\n~~~").blocks);
  assert.deepStrictEqual(lv.map(b => b.type + ":" + b.start + "-" + b.end), ["paragraph:0-1", "heading:1-2", "paragraph:2-4", "paragraph:5-6", "code:6-9"]);
});

const sum = blocks => MD.leaves(blocks).map(b => `${b.type}:${b.start}-${b.end}`);

test("reference links use definitions from the whole document", () => {
  const p = MD.parse("See [the site][s] and [s].\n\n[s]: http://x.com \"Home\"\n");
  assert.deepStrictEqual(sum(p.blocks), ["paragraph:0-1", "refdef:2-3"]);
  const para = MD.leaves(p.blocks)[0];
  assert.strictEqual(MD.inline(para.text), 'See <a href="http://x.com" title="Home">the site</a> and <a href="http://x.com" title="Home">s</a>.');
  assert.strictEqual(MD.plainOf(para.text), "See the site and s.");
});

test("nested emphasis", () => {
  assert.strictEqual(MD.inline("***a** b*"), "<em><strong>a</strong> b</em>");
  assert.strictEqual(MD.inline("**a *b* c**"), "<strong>a <em>b</em> c</strong>");
});

test("list with 4-space nested items", () => {
  const p = MD.parse("- a\n    - b\n        - c\n- d\n");
  const list = p.blocks[0];
  assert.strictEqual(list.items.length, 2);
  const nested = list.items[0].children[1];
  assert.strictEqual(nested.type, "list");
  assert.strictEqual(nested.items[0].children[1].type, "list");
  assert.deepStrictEqual(sum(p.blocks), ["paragraph:0-1", "paragraph:1-2", "paragraph:2-3", "paragraph:3-4"]);
});

test("ordered list keeps its start number", () => {
  const list = MD.parse("3. x\n4. y\n").blocks[0];
  assert.strictEqual(list.ordered, true);
  assert.strictEqual(list.startNum, 3);
  assert.strictEqual(list.items.length, 2);
  assert.strictEqual(MD.parse("- x\n").blocks[0].startNum, null);
});

test("table inside a list item: prefix and write-back", () => {
  const p = MD.parse("- item\n\n  | a | b |\n  |---|---|\n  | 1 | 2 \\| x |\n\n- next\n");
  const t = MD.leaves(p.blocks).find(b => b.type === "table");
  assert.strictEqual(t.prefix, "  ");
  assert.deepStrictEqual(t.rows, [["1", "2 \\| x"]]);
  t.rows[0][0] = "9";
  const lv = MD.leaves(p.blocks);
  MD.spliceLeaf(p.lines, lv, t, MD.tableToLines(t));
  assert.strictEqual(p.lines.join("\n"), "- item\n\n  | a | b |\n  | --- | --- |\n  | 9 | 2 \\| x |\n\n- next\n");
  const again = MD.parse(p.lines.join("\n"));
  assert.strictEqual(MD.leaves(again.blocks).filter(b => b.type === "table").length, 1);
});

test("table on a list marker line keeps its marker", () => {
  const p = MD.parse("- | a | b |\n  |---|---|\n  | 1 | 2 |\n");
  const t = MD.leaves(p.blocks)[0];
  assert.deepStrictEqual(t.header, ["a", "b"]);
  assert.deepStrictEqual(MD.tableToLines(t), ["- | a | b |", "  | --- | --- |", "  | 1 | 2 |"]);
});

test("entities and escapes", () => {
  assert.strictEqual(MD.inline("AT&amp;T"), "AT&amp;T");
  assert.strictEqual(MD.inline("&copy; &lt;b&gt;"), "© &lt;b&gt;");
  assert.strictEqual(MD.plainOf("AT&amp;T"), "AT&T");
});

test("unsafe URLs blocked, images and relative URLs resolved", () => {
  const resolve = u => (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : "file:///base/" + u);
  assert.strictEqual(MD.inline("[x](rel.md)", { resolve }), '<a href="file:///base/rel.md">x</a>');
  assert.strictEqual(MD.inline("![a](pic.png)", { resolve }), '<img src="file:///base/pic.png" alt="a">');
  assert.strictEqual(MD.inline("[x](vbscript:y)").includes("vbscript"), false);
  assert.strictEqual(MD.inline("![x](data:text/html,y)").includes("data:"), false);
  assert.ok(MD.inline("![x](data:image/png;base64,AA)").includes('src="data:image/png;base64,AA"'));
});

test("raw HTML blocks are shown as text; README.md is not linkified", () => {
  const lv = MD.leaves(MD.parse("<div>\n<b>hi</b>\n</div>\n\ntext\n").blocks);
  assert.deepStrictEqual(lv.map(b => b.type), ["html", "paragraph"]);
  assert.strictEqual(lv[0].text, "<div>\n<b>hi</b>\n</div>");
  assert.strictEqual(MD.inline("see README.md or https://a.com"), 'see README.md or <a href="https://a.com">https://a.com</a>');
});

test("CRLF file round-trips after an edit", () => {
  const src = "# T\r\n\r\npara one\r\n\r\n| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\n- x\r\n- y\r\n";
  const p = MD.parse(src);
  assert.strictEqual(p.eol, "\r\n");
  assert.strictEqual(p.lines.join(p.eol), src);
  const lv = MD.leaves(p.blocks);
  MD.spliceLeaf(p.lines, lv, lv[1], ["para two", "second line"]);
  const t = lv.find(b => b.type === "table");
  t.rows[0][1] = "9";
  MD.spliceLeaf(p.lines, lv, t, MD.tableToLines(t));
  const out = p.lines.join(p.eol);
  assert.strictEqual(out, "# T\r\n\r\npara two\r\nsecond line\r\n\r\n| a | b |\r\n| --- | --- |\r\n| 1 | 9 |\r\n\r\n- x\r\n- y\r\n");
  assert.strictEqual(out.replace(/\r\n/g, "").includes("\n"), false);
  assert.strictEqual(MD.leaves(MD.parse(out).blocks).length, lv.length);
});

test("single newlines inside a paragraph render as line breaks", () => {
  assert.strictEqual(MD.inline("Ann Lee\nBo Chen\nCy Diaz"), "Ann Lee<br>\nBo Chen<br>\nCy Diaz");
});

const tableOf = p => MD.leaves(p.blocks).find(b => b.type === "table");

test("each unchanged line keeps its own ending", () => {
  const src = "a\nb\r\nc\n\rd";
  const p = MD.parse(src);
  assert.deepStrictEqual(p.lines, ["a", "b", "c", "", "d"]);
  assert.strictEqual(p.eol, "\n");
  assert.strictEqual(MD.joinLines(p.lines, p.eols), src);
  const edit = lines => MD.joinLines(lines, MD.carryEols(p.lines, p.eols, lines, p.eol));
  assert.strictEqual(edit(["a", "b", "C", "", "d"]), "a\nb\r\nC\n\rd");
  assert.strictEqual(edit(["a", "b", "new", "c", "", "d"]), "a\nb\r\nnew\nc\n\rd");
  assert.strictEqual(edit(["a", "c", "", "d"]), "a\nc\n\rd");
  assert.strictEqual(edit(["a", "b", "c", "", "d", ""]), "a\nb\r\nc\n\rd\n");
  assert.strictEqual(edit([""]), "");
});

test("table write-back keeps cells after a stray backtick and cells past the last column", () => {
  const t = tableOf(MD.parse("| a` | b` |\n|---|---|\n| don`t | x |\n| 1 | 2 | 3 |\n"));
  assert.deepStrictEqual(t.header, ["a`", "b`"]);
  assert.deepStrictEqual(t.rows, [["don`t", "x"], ["1", "2"]]);
  assert.deepStrictEqual(MD.tableToLines(t).slice(2), ["| don`t | x |", "| 1 | 2 | 3 |"]);
});

test("an escaped pipe in table code shows without its backslash", () => {
  assert.strictEqual(MD.inline(MD.cellSource("`a\\|b`")), "<code>a|b</code>");
});

test("ordered list can start at 0", () => {
  assert.strictEqual(MD.parse("0. x\n1. y\n").blocks[0].startNum, 0);
});

test("#fragment links find their heading", () => {
  const lv = MD.leaves(MD.parse("# My *Big* Section!\n\n## Usage\n\n## Usage\n").blocks);
  assert.strictEqual(MD.headingFor(lv, "my-big-section").start, 0);
  assert.strictEqual(MD.headingFor(lv, "usage-1").start, 4);
  assert.strictEqual(MD.headingFor(lv, "nope"), null);
});
