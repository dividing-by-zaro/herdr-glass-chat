// glass: the sidebar's Folders list (it took the place of Herdr's Spaces list, from which
// this mod was first cloned; Apache-2.0, see NOTICE). Sessions are sorted by the project
// folder they mostly work in (contentgen, contentgen-evals, scenekit…), as the chat mod
// works it out (folders.js). A row is a folder: click it to show its sessions in the tab
// bar, + to start a chat there. Folders started in lately stay listed as shortcuts.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, run, openOverlay, theme, shared, setShared, layout, home } from "herdr";
import { folderOfTab, projectOf } from "./folders.js";

// The chat mod's New chat form, on that machine, starting in that folder.
const newChat = (machine, folder) => openOverlay({ mod: "chat", kind: "dialog", width: 760, height: 0.85, props: { machine, folder } });

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const RAIL_CELL = 32;
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const tilde = (p) => (p && p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);

// Every session tab (settled tabs hold a chat's hidden terminal: not sessions of their own),
// with its folder.
export function sessions() {
  const ps = panes(), all = terminals();
  const out = [];
  for (const s of spaces()) for (const tab of s.tabs ?? []) {
    if (tab.settled && !tab.active) continue;
    const f = folderOfTab(tab.id, ps, all);
    out.push({ tab, space: s, folder: f, key: f?.key ?? `${s.machine ?? ""}:${s.folder ?? ""}` });
  }
  return out;
}

export default class Folders extends View {
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    // Each folder's last shown tab, so clicking the folder goes back to it.
    try { this.last = JSON.parse(localStorage.getItem("last") ?? "{}") ?? {}; } catch { this.last = {}; }
    cx.timer.every(1000, (cx) => cx.notify());
  }

  // Show a folder: its last shown session, else its newest, else a New chat there.
  open(f, list) {
    const mine = list.filter((x) => x.key === f.key);
    const pick = mine.find((x) => x.tab.id === this.last[f.key]) ?? mine.at(-1);
    if (!pick) return newChat(f.machine, f.path);
    if (!pick.space.active) run("space.select", { id: pick.space.id });
    run("tab.select", { id: pick.tab.id });
  }

  // The worst state among a folder's sessions' terminals.
  status(mine, ps) {
    const tabs = new Set(mine.map((x) => x.tab.id));
    let top = null;
    for (const p of ps) if (tabs.has(p.tab) && (RANK[p.status] ?? 0) > (RANK[top] ?? 0)) top = p.status;
    return top;
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const list = sessions();
    const ps = panes();
    const activeSpace = spaces().find((s) => s.active);
    const current = list.find((x) => x.space.active && x.tab.active) ?? null;
    if (current && this.last[current.key] !== current.tab.id) {
      this.last[current.key] = current.tab.id;
      localStorage.setItem("last", JSON.stringify(this.last));
    }
    setShared("glass.folder.current", current?.key ?? null);

    // Folders with sessions, then recent New chat folders without any.
    const folders = new Map();
    for (const x of list) if (x.folder && !folders.has(x.key)) folders.set(x.key, x.folder);
    const recent = [];
    for (const r of shared("chat.recent") ?? []) {
      // A folder of projects (~/Documents/github) isn't a project: no shortcut for it.
      const path = projectOf(r.folder);
      const key = `${r.machine ?? ""}:${path}`;
      if (path && !folders.has(key) && !recent.some((f) => f.key === key)) recent.push({ path, name: path.split("/").pop(), machine: r.machine ?? null, key });
    }
    const byName = (a, b) => a.name.localeCompare(b.name);
    const open = [...folders.values()].sort(byName);

    const row = (f, live) => {
      const mine = list.filter((x) => x.key === f.key);
      const on = current?.key === f.key;
      const st = this.status(mine, ps);
      const dot = st === "blocked" || st === "done" ? div().size(7).rounded(4).flex_none().bg(t[st] ?? t.dim) : null;
      if (collapsed) {
        return h_flex().flex_none().justify_center().child(h_flex().id(`folder-${f.key}`).relative().w(RAIL_CELL).h(26).rounded(6)
          .justify_center().items_center().tooltip(f.machine ? `${f.name} · ${f.machine}` : f.name)
          .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
          .on_click(() => this.open(f, list))
          .child(div().text_color(on ? t.foreground : live ? t.muted : t.dim).child(([...f.name][0] ?? "?").toUpperCase()))
          .when(Boolean(dot), (el) => el.child(div().absolute().right(3).top(4).child(dot))));
      }
      return h_flex().id(`folder-${f.key}`).px(8).h(30).flex_none().gap(8).items_center().rounded(8)
        .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .cursor_pointer()
        .tooltip(tilde(f.path) + (f.machine ? ` on ${f.machine}` : ""))
        .on_hover((h, cx) => { this.hovered = h ? f.key : this.hovered === f.key ? null : this.hovered; cx.notify(); })
        .on_click(() => this.open(f, list))
        .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(live ? t.muted : t.dim))
        .child(div().flex_1().min_w(0).truncate().text_color(live ? t.foreground : t.muted).child(f.name))
        .when(Boolean(f.machine), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(f.machine)))
        .when(Boolean(dot), (el) => el.child(dot))
        .when(live && this.hovered !== f.key, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(mine.length))))
        .when(this.hovered === f.key, (el) => el.child(div().id(`folder-new-${f.key}`).flex_none().size(20).rounded(5).flex().items_center().justify_center()
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`New chat in ${f.name}`)
          .on_click((_e, cx) => { cx.stop_propagation(); newChat(f.machine, f.path); })
          .child(svg("mods/workspace-chrome/plus.svg").size(12))));
    };

    const rows = [...open.map((f) => row(f, true))];
    if (recent.length && !collapsed) rows.push(div().id("folders-recent").h(24).pt(8).px(8).flex_none().text_size(11).text_color(t.dim).child("Recent"));
    rows.push(...recent.map((f) => row(f, false)));
    if (!rows.length) rows.push(div().px(8).py(6).text_size(12).text_color(t.dim).child("No sessions yet"));

    const here = current?.folder;
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, (el) => el.pl(0).pr(0).justify_center())
        .when(!collapsed, (el) => el.child("Folders"))
        .child(div().id("folder-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(here ? `New chat in ${here.name}` : "New chat")
          .on_click(() => newChat(here?.machine ?? activeSpace?.machine ?? null, here?.path ?? null)).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        .children(rows));
  }
}
