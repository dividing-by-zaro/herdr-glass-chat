// glass: the Outputs panel. What sessions made, newest first: pages, documents, videos,
// images and sheets their tools wrote or their replies point at, as the chat mod finds them
// (published as shared("glass.outputs:<terminal>")). Click to open in its app (Markdown in
// Typora), right-click for Open / Reveal in Finder / Copy path.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, terminals, exec, theme, shared, openOverlay, home } from "herdr";
import * as fs from "fs/promises";
import { terminalOfTab, folderOfTerminal } from "./folders.js";

function fileMenu(path) {
  openOverlay({ mod: "herdr-glass-file-menu", kind: "popup", width: 210, height: 3 * 31 + 10, props: { path, on: null } });
}

const MD = /\.(md|markdown)$/i;
function openFile(path) {
  exec("sh", ["-c", MD.test(path) ? 'open -a Typora "$1" 2>/dev/null || open "$1"' : 'open "$1"', "sh", path]).catch(() => {});
}

const KIND = [
  [/\.html?$/i, "Pages"], [/\.(md|markdown|txt|pdf|docx)$/i, "Documents"], [/\.(mp4|mov|webm|m4a|mp3|wav)$/i, "Video and audio"],
  [/\.(png|jpe?g|gif|webp|svg)$/i, "Images"], [/\.(csv|tsv|xlsx|pptx)$/i, "Sheets and slides"],
];
const kindOf = (p) => KIND.find(([re]) => re.test(p))?.[1] ?? "Other";
const tilde = (p) => (p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default class Outputs extends View {
  init(_props, cx) {
    this.all = localStorage.getItem("all") === "1";
    this.stat = new Map(); // path -> { at: mtime ms } | null (gone)
    this.looking = false;
    cx.timer.every(3000, (cx) => this.refresh(cx));
    this.refresh(cx);
  }

  // The shown session's terminal (the active tab's), and the paths to list.
  paths() {
    const ps = panes(), all = terminals();
    const space = spaces().find((s) => s.active);
    const tab = space?.tabs?.find((x) => x.active);
    const term = tab ? terminalOfTab(tab.id, ps, all) : null;
    const from = this.all ? all.filter((x) => x.state === "live").map((x) => x.address) : term ? [term] : [];
    const out = new Map();
    for (const a of from) for (const p of shared(`glass.outputs:${a}`) ?? []) if (!out.has(p)) out.set(p, a);
    return { term, items: [...out].map(([path, term]) => ({ path, term })), all };
  }

  // Look each file up (when it last changed; gone ones are dropped), a few seconds apart.
  refresh(cx) {
    if (this.looking) return cx.notify();
    const { items } = this.paths();
    const todo = items.map((i) => i.path);
    this.looking = true;
    cx.spawn(async (cx) => {
      try {
        await Promise.all(todo.map(async (p) => {
          try { const s = await fs.stat(p); this.stat.set(p, { at: Number(s.mtimeMs ?? Date.parse(s.mtime)) || 0 }); } catch { this.stat.set(p, null); }
        }));
      } finally { this.looking = false; cx.notify(); }
    });
  }

  render() {
    const t = theme();
    const { term, items, all } = this.paths();
    const known = items.filter((i) => this.stat.get(i.path)).map((i) => ({ ...i, at: this.stat.get(i.path).at }));
    known.sort((a, b) => b.at - a.at);
    const groups = [];
    for (const i of known) {
      const k = kindOf(i.path);
      (groups.find((g) => g.k === k) ?? (groups.push({ k, rows: [] }), groups.at(-1))).rows.push(i);
    }
    groups.sort((a, b) => b.rows[0].at - a.rows[0].at);

    const toggle = (id, label, on) => div().id(`outputs-${id}`).px(8).h(24).flex().items_center().rounded(6).text_size(12)
      .when(on, (el) => el.bg(t.selected).text_color(t.foreground)).when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.all = id === "all"; localStorage.setItem("all", this.all ? "1" : "0"); this.refresh(cx); })
      .child(label);

    const row = (i) => {
      const name = i.path.split("/").pop();
      const dir = tilde(i.path.slice(0, -name.length - 1));
      const where = this.all ? folderOfTerminal(i.term, all)?.name : null;
      return h_flex().id(`out-${i.path}`).px(8).h(40).flex_none().gap(9).items_center().rounded(8).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(tilde(i.path))
        .on_click(() => openFile(i.path))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); fileMenu(i.path); })
        .child(svg("mods/herdr-glass-outputs/file.svg").size(14).flex_none().text_color(t.muted))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(name))
          .child(div().truncate().text_size(11).text_color(t.dim).child(where ? `${where} · ${dir}` : dir)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(i.at)));
    };

    const empty = !term && !this.all ? "No session shown" : "Nothing made yet";
    return v_flex().size_full().min_h(0).text_size(13)
      .child(h_flex().h(36).px(10).gap(4).flex_none().items_center()
        .child(toggle("session", "This session", !this.all))
        .child(toggle("all", "All sessions", this.all)))
      .child(v_flex().flex_1().min_h(0).px(6).pb(12).overflow_y_scrollbar()
        .when(!known.length, (el) => el.child(div().px(8).py(10).text_size(12).text_color(t.dim).child(empty)))
        .children(groups.flatMap((g) => [
          div().id(`kind-${g.k}`).px(8).pt(10).pb(4).flex_none().text_size(11).text_color(t.dim).child(g.k),
          ...g.rows.map(row),
        ])));
  }
}
