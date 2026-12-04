// glass: a clone of Herdr's `tabs` mod 0.1.18 (Apache-2.0, see NOTICE), changed for Herdr Glass:
// no bottom border, since the bar sits in a glass card with its own border, and the
// sidebar's spacing: tab pills 8px from the card's edge with an 8px radius, 26px high like
// the panel buttons. Blocks after it in its row (a mod's own panel button) get the edge.
// chat: with chat-tabs' Move to chat and Back to chat buttons from github.com/naruse/herdr-chat (MIT).
import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, run, exec, notify, openOverlay, theme, window, shared, layout, settings } from "herdr";
import { folderOfTab } from "./folders.js";

// glass: true when this mod's block has blocks after it in its row, such as a mod's own
// panel button; then they carry the bar's right edge and this one ends with the 3px gap.
function followed(node) {
  const kids = node?.children ?? [];
  const at = kids.findIndex(k => k.content?.mod === "herdr-glass-chat-tabs");
  if (at >= 0) return node.type === "row" && at < kids.length - 1;
  return kids.some(followed);
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// chat: Claude Code or Codex, the agents the chat mod can show.
function isAgent(pane) {
  const term = pane.terminal && terminals().find((x) => x.address === pane.terminal);
  const argv0 = term?.argv?.[0]?.split("/").pop() ?? "";
  const what = `${term?.report?.app ?? ""} ${term?.foreground?.name ?? ""} ${term?.program?.key ?? ""} ${argv0}`.toLowerCase();
  return what.includes("claude") || what.includes("codex");
}

// chat: an agent terminal that moved out of its chat's tab (the chat's Hide terminal).
function hasChat(pane) {
  return Boolean(terminals().find((x) => x.address === pane.terminal)?.labels?.["chat.tab"]);
}

// chat: the tab of the chat that agent terminal stepped out of, as tabs are named in the
// lists (with the machine in front for another machine's terminal).
function chatTabOf(pane) {
  const term = pane.terminal && terminals().find((x) => x.address === pane.terminal);
  const id = term?.labels?.["chat.tab"];
  if (!id) return null;
  return term.address.includes("/") ? `${term.address.split("/")[0]}/${id}` : id;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // chat: when each Claude or Codex terminal without a chat was first seen (null: leave it).
    this.agentsSeen = null;
    cx.timer.every(500, (cx) => this.chatNewAgents(cx));
  }

  // chat: a new Claude or Codex terminal opens in a chat. One that has run 1.5 s with no chat
  // in its tab (the New chat form adds its own) gets one; those running when Herdr started,
  // or whose chat was closed, are left as they are.
  chatNewAgents(cx) {
    const now = Date.now();
    const open = panes().filter((p) => p.terminal && isAgent(p) && !hasChat(p));
    if (!this.agentsSeen) {
      this.agentsSeen = new Map(open.map((p) => [p.terminal, null]));
      return;
    }
    for (const p of open) {
      const at = this.agentsSeen.get(p.terminal);
      if (at === undefined) this.agentsSeen.set(p.terminal, now);
      if (at == null || now - at < 1500) continue;
      this.agentsSeen.set(p.terminal, null);
      if (!panes().some((q) => q.tab === p.tab && q.mod === "chat")) this.openChat({ id: p.tab }, cx, p);
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // chat: "Move to chat" shows while the tab has a Claude or Codex terminal and no chat.
  // It opens one beside the agent's terminal (the focused one first) and zooms it; once
  // there's a chat, its own header shows or hides the terminal. "Back to chat" shows in
  // the tab of an agent terminal that Hide terminal moved out of its chat (Herdr shows
  // that tab when the agent is picked from a list): it goes to the chat's tab and puts
  // this one away again.
  chatIn(tab, space) {
    const inTab = panes().filter((p) => p.tab === tab?.id);
    const back = inTab.map(chatTabOf).find((id) => id && id !== tab?.id && space?.tabs?.some((x) => x.id === id));
    return {
      back,
      chat: inTab.find((p) => p.mod === "chat"),
      agent: inTab.find((p) => p.focused && isAgent(p) && !hasChat(p)) ?? inTab.find((p) => isAgent(p) && !hasChat(p)),
    };
  }

  openChat(tab, cx, pick) {
    const { chat, agent: found } = this.chatIn(tab);
    const agent = pick ?? found;
    if (chat || !agent) return;
    run("pane.split", { direction: "right", pane: agent.pane, mod: "chat", props: { terminal: agent.terminal } });
    // run() gives no pane id: zoom the chat once it's in the tab.
    cx.spawn(async () => {
      for (let i = 0; i < 20; i++) {
        await exec("sh", ["-c", "sleep 0.1"]);
        const { chat } = this.chatIn(tab);
        if (chat) return run("pane.zoom", { pane: chat.pane });
      }
      notify({ title: "Couldn't open the chat", body: "The chat pane didn't appear", level: "error" });
    });
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    // chat: settled tabs are put away (a chat's hidden agent terminal lives in one) unless shown.
    const open = (space?.tabs ?? []).filter((x) => !x.settled || x.active);
    // glass: only the sessions in the shown session's folder (the sidebar's Folders list
    // switches folders); a tab whose folder isn't known yet stays.
    const ps = panes(), all = terminals();
    const keyOf = new Map(open.map((x) => [x.id, folderOfTab(x.id, ps, all)?.key ?? null]));
    const here = keyOf.get(open.find((x) => x.active)?.id);
    const shown = here ? open.filter((x) => x.active || !keyOf.get(x.id) || keyOf.get(x.id) === here) : open;
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(8).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(26).px(8).gap(7).rounded(8).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(8, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 8;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(8)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    const tab = shown.find((c) => c.active);
    const { chat, agent, back } = this.chatIn(tab, space);
    const chatButton = (id, label, action) => h_flex().id(id).h(26).px(8).gap(5).flex_none().items_center().rounded(8)
      .text_size(12).bg(t.chrome).text_color(t.accent).border_1().border_color(t.accent)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(action)
      .child(svg("mods/herdr-glass-chat-tabs/chat.svg").size(14)).child(label);
    return h_flex().size_full().min_w(0).pr(followed(root) ? 3 : 8).pl(lightsPadding).gap(3).items_center().bg(t.chrome)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "herdr-glass-new-menu", kind: "popup", width: 250, height: 512 })))
      .when(Boolean(agent && !chat), el => el.child(chatButton("panel-chat", "Move to chat", (_e, cx) => this.openChat(tab, cx))))
      .when(Boolean(back && !chat), el => el.child(chatButton("panel-back-chat", "Back to chat", () => { run("tab.select", { id: back }); run("tab.settle", { id: tab.id }); })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/herdr-glass-chat-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/herdr-glass-chat-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/herdr-glass-chat-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
