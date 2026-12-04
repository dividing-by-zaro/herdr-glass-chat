// glass: the right-click menu for a file anywhere in Herdr Glass (the Files and Changes
// panels, the chat, the Images panel): Open, Reveal in Finder, Copy path.
// Opened as a popup with props { path, on }: `path` absolute, `on` the machine it's on
// (null: this computer), `missing` true for a deleted file. Another machine's file, or a
// deleted one, can only have its path copied.
// Other mods open it with: openOverlay({ mod: "herdr-glass-file-menu", kind: "popup", props: { path, on } }).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, props, closeOverlay, theme, window } from "herdr";

const sh = (script, ...args) => exec("sh", ["-c", script, "sh", ...args]);

// A file in its default app, Markdown in Typora (as clicking a link does).
const open = (p) => sh(`case "$1" in *.md|*.MD|*.markdown|*.mdown|*.mkd) md=1;; *) md=;; esac
  if [ "$(uname)" = Darwin ]; then
    if [ -n "$md" ]; then open -a Typora "$1" 2>/dev/null || open "$1"; else open "$1"; fi
  elif [ -n "$md" ] && command -v typora >/dev/null 2>&1; then typora "$1" >/dev/null 2>&1 &
  else xdg-open "$1" >/dev/null 2>&1 & fi`, p);

// Finder with the file selected; elsewhere the file manager, selecting it where it can.
const reveal = (p) => sh(`if [ "$(uname)" = Darwin ]; then open -R "$1"
  elif command -v dbus-send >/dev/null 2>&1 && dbus-send --session --print-reply --dest=org.freedesktop.FileManager1 \\
    /org/freedesktop/FileManager1 org.freedesktop.FileManager1.ShowItems array:string:"file://$1" string:"" >/dev/null 2>&1; then :
  else xdg-open "$(dirname "$1")" >/dev/null 2>&1 & fi`, p);

const copy = (p) => sh(`if command -v pbcopy >/dev/null 2>&1; then printf "%s" "$1" | pbcopy
  elif [ -n "$WAYLAND_DISPLAY" ] && command -v wl-copy >/dev/null 2>&1; then printf "%s" "$1" | wl-copy
  elif command -v xclip >/dev/null 2>&1; then printf "%s" "$1" | xclip -selection clipboard
  else printf "%s" "$1" | xsel --clipboard --input; fi`, p);

function items(p) {
  if (!p?.path) return [];
  const mac = window()?.platform !== "linux" && window()?.platform !== "windows";
  return [
    ...(p.on || p.missing ? [] : [
      ["Open", "file-text", () => open(p.path)],
      [mac ? "Reveal in Finder" : "Show in folder", "folder", () => reveal(p.path)],
    ]),
    ["Copy path", "copy", () => copy(p.path)],
  ];
}

export default class FileMenu extends View {
  init(_props, cx) {
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i) {
    const it = items(props())[i];
    closeOverlay(props()?.overlay);
    it?.[2]();
  }

  render() {
    const t = theme();
    const list = items(props());
    return v_flex().id("file-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(list.map(([label, icon], i) => h_flex().id(`fm-${i}`).h(31).px(8).gap(9).rounded(7).items_center()
        .text_color(t.foreground).when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click(() => this.choose(i))
        .child(svg(`mods/herdr-glass-file-menu/${icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(label))));
  }
}
