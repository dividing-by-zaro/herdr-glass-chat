// A chat view of an agent terminal (Claude Code or Codex): its session log
// rendered as markdown with images, and a composer that types into it.
// Opened as a dialog (mod.open:chat, Cmd+N) it is the New chat form: it starts
// the agent in a new space and opens a chat pane there, zoomed over the
// agent's terminal, with props { terminal, started: true }.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea, Popover, InputState, Input } from "gpui-base";
import {
  exec, hc, run, props, terminals, agents, panes, spaces, theme, settings, appHome, home,
  watchFolder, nextCommand, pickFolder, shared, setShared, closeOverlay, machines, notify,
  openOverlay, focused, window as appWindow,
} from "herdr";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { Transcript } from "./parse.js";
import { Tail, locate, agentKind, machineOf } from "./source.js";
import { catalog, launchArgv, modelName, switchModel } from "./models.js";
import { emojify, emojiMatches } from "./emoji.js";
import { parsePrompt, choose, menuAtBottom } from "./prompt.js";
import { loadCommands, matchCommands } from "./commands.js";
import { sessionOf, listSessions, codexCalls } from "./sdk.js";
import { copyText, pasteImage, openFile, openLink, pickFiles, imageSize, askAI, replyJSON } from "./platform.js";
import { projectOf, containers } from "./folders.js";
import { herdr, chatTab, away, hide, show } from "./backstage.js";

const ASK_FIRST = "Answer the question above first.";
// Menus over the conversation: solid enough that text behind them doesn't show through.
const MENU_BG = "#1d2026fa";
// What each effort level does, shown on hover in the model menu.
const EFFORT_TIPS = {
  minimal: "Barely thinks before answering: the fastest",
  none: "Answers without thinking first: the fastest",
  low: "Thinks briefly: quick and light on usage. Good for small edits and simple questions",
  medium: "Thinks a moderate amount: a balance of speed and care for everyday work",
  high: "Thinks longer before acting: better for tricky bugs and changes across many files",
  xhigh: "Thinks a lot: for hard problems; slower and uses more of your limits",
  max: "Thinks as much as it can: the slowest, for the hardest problems",
};
// Used when Claude Code doesn't describe a model itself.
const MODEL_TIPS = {
  opus: "The most capable model for complex, long-running work",
  sonnet: "Fast and capable: a balance for most everyday work",
  haiku: "The fastest and lightest: for quick, simple tasks",
};

const CACHE = "data/chat";
const PAGE = 60;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i;
const AGENTS = { claude: "Claude Code", codex: "Codex" };

const sleep = (cx, ms) => new Promise((r) => cx.timer.after(ms, () => r()));
const hash = (s) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const shellEscape = (p) => p.replace(/([ \\'"()&;$`!*?[\]{}<>|#~])/g, "\\$1");
const localId = (id) => id?.split("/").pop();
const tilde = (p) => (p?.startsWith(home()) ? "~" + p.slice(home().length) : p);

// The shown space: where a new chat starts by default.
const activeSpace = () => spaces().find((s) => s.active) ?? null;

// Makes a space running the agent, opens a chat pane beside its terminal and
// zooms the chat over it. One shell run, because showing the new space closes
// the New chat dialog, and a closed dialog's unfinished tasks are cancelled.
const NEW_SPACE = `
H=$(command -v herdr-app || echo "$HOME/.local/bin/herdr-app")
out=$("$H" do "\${3:-space.new}" "$1") || { echo "$out" >&2; exit 1; }
term=$(printf '%s\n' "$out" | sed -n 's/.*"terminal": *"\\([^"]*\\)".*/\\1/p')
[ -n "$term" ] || { echo "$out" >&2; exit 1; }
"$H" do pane.focus "{\\"terminal\\":\\"$term\\"}" >/dev/null
props=$(printf '%s' "$2" | sed "s|__TERM__|$term|")
split=$("$H" do pane.split "{\\"direction\\":\\"right\\",\\"mod\\":\\"chat\\",\\"props\\":$props}") || { echo "$split" >&2; exit 1; }
pane=$(printf '%s\n' "$split" | sed -n 's/.*"pane": *"\\([^"]*\\)".*/\\1/p')
[ -n "$pane" ] && "$H" do pane.zoom "{\\"pane\\":\\"$pane\\"}" >/dev/null
echo "$term"`;


// Claude Code's permission modes, in its shift+tab order, and how its footer names them.
const MODES = [
  { id: "default", label: "Ask before edits", desc: "Claude asks before changing files or running commands" },
  { id: "acceptEdits", label: "Accept edits", desc: "Edits go through; other actions still ask" },
  { id: "plan", label: "Plan mode", desc: "Claude plans and reads, and changes nothing" },
  { id: "auto", label: "Auto mode", desc: "Claude decides what's safe to run without asking" },
  { id: "bypassPermissions", label: "Bypass permissions", desc: "Nothing asks first" },
];
// Codex's /permissions presets, with the names older versions gave them.
const CODEX_MODES = [
  { id: "ask", label: "Ask for approval", desc: "Works in this folder; asks for the internet or anything outside it", match: /^(Ask for approval|Default|Auto)\b/ },
  { id: "auto", label: "Approve for me", desc: "Only asks for actions that look unsafe", match: /^Approve for me\b/ },
  { id: "full", label: "Full Access", desc: "Edits anywhere and uses the internet without asking", match: /^Full Access\b/ },
  { id: "read", label: "Read Only", desc: "Reads files; asks before any edit or the internet", match: /^Read Only\b/ },
];
const modesOf = (kind) => (kind === "codex" ? CODEX_MODES : MODES);
// Shortcuts: ⌘ on macOS, Ctrl on Linux and Windows.
const MAC = (() => { try { return appWindow().platform === "macos"; } catch { return true; } })();
const shortcut = (key) => (MAC ? `⌘${key}` : `Ctrl+${key}`);
const modeOf = (screen) => /accept edits on/i.test(screen) ? "acceptEdits" : /plan mode on/i.test(screen) ? "plan"
  : /auto mode on/i.test(screen) ? "auto" : /bypass permissions on/i.test(screen) ? "bypassPermissions" : "default";

// Hints a terminal shows while one of its pickers or panels is open.
const DIALOG = /(esc to (cancel|close|exit|go back|dismiss)|enter to (select|confirm|continue|save|apply)|to navigate|↑\/↓|↑↓|(?<!shift\+)tab to switch|space to (toggle|select)|press esc|esc back|enter continue|\besc close\b)/i;

// Code blocks a shell can run as they are: ▶ runs these in a console beside the chat.
const SHELL_LANGS = new Set(["", "sh", "bash", "zsh", "fish", "shell", "console", "shell-session", "terminal", "powershell", "pwsh", "ps1", "ps", "cmd", "bat", "batch", "nu"]);

// The commands in a shell block, without the "$ " prompts a session transcript shows.
function shellCommands(code) {
  const lines = code.split("\n");
  const prompted = lines.filter((l) => /^\s*[$%>]\s/.test(l));
  // A transcript (prompts and output): only the prompted lines are commands.
  return (prompted.length ? prompted.map((l) => l.replace(/^\s*[$%>]\s/, "")) : lines).join("\n").trim();
}

// glass: text as a fenced block whose fence outlasts any ~ run inside it, so a line of
// ~~~~ in a command or its output can't end the block early.
function fenced(text, lang = "text") {
  const runs = (text.match(/^\s*~{3,}/gm) ?? []).map((r) => r.trim().length);
  const fence = "~".repeat(Math.max(4, ...runs.map((n) => n + 1)));
  return `${fence}${lang}\n${text}\n${fence}`;
}

// A reply cut into markdown and fenced code blocks: [{ md } | { code, lang, fence }].
// Fences may be indented (a block inside a list item); its lines lose that indent.
function splitCode(text) {
  const lines = text.split("\n");
  const out = [];
  let md = [];
  for (let i = 0; i < lines.length; i++) {
    // glass: the language is the info string's first word ("```python title=x" too); a
    // backtick fence's info string can't hold a backtick.
    const open = /^(\s{0,6})(`{3,}|~{3,})\s*([\w+.#-]*)([^\n]*)$/.exec(lines[i]);
    if (open && open[2][0] === "`" && open[4].includes("`")) { md.push(lines[i]); continue; }
    if (!open) { md.push(lines[i]); continue; }
    const [, indent, fence, lang] = open;
    let j = i + 1;
    while (j < lines.length && !new RegExp(`^\\s{0,6}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(lines[j])) j++;
    if (j >= lines.length) { md.push(lines[i]); continue; }
    if (md.join("").trim()) out.push({ md: md.join("\n") });
    md = [];
    const code = lines.slice(i + 1, j).map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n");
    out.push({ code, lang, fence });
    i = j;
  }
  if (md.join("").trim() || !out.length) out.push({ md: md.join("\n") });
  return out;
}

// A Codex rollout file's thread id.
const threadOf = (file) => /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file ?? "")?.[1] ?? null;

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

// Tool calls, as the Claude app words them: a verb per kind of tool, counted.
const TOOL_KINDS = [
  [/^(Bash|exec_command|shell|local_shell|unified_exec|BashOutput|KillShell)$/i, "ran", "command", "commands"],
  [/^(Read|NotebookRead|view_image)$/i, "read", "file", "files"],
  [/^(Edit|MultiEdit|NotebookEdit|apply_patch|patch)$/i, "edited", "file", "files"],
  [/^Write$/i, "wrote", "file", "files"],
  [/^(Grep|Glob|LS|search|find)$/i, "searched", "time", "times"],
  [/^(WebFetch|web_fetch)$/i, "fetched", "page", "pages"],
  [/^(WebSearch|web_search)$/i, "searched the web", "time", "times"],
  [/^(Task|Agent)$/i, "ran", "agent", "agents"],
  [/^(TodoWrite|update_plan)$/i, "updated the plan", "time", "times"],
];
const toolKind = (name) => TOOL_KINDS.find(([re]) => re.test(name ?? "")) ?? null;
// "mcp__claude-in-chrome__navigate" → "navigate"; Codex's exec_command → Bash.
const toolName = (name) => {
  const k = toolKind(name);
  if (k?.[2] === "command") return "Bash";
  if (k && /apply_patch|patch/i.test(name)) return "Edit";
  return (name ?? "Tool").replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "").replace(/^mcp__/, "");
};
// What a call worked on, in a few words: a file's name, else its description or command's first line.
const toolTarget = (i) => {
  const c = (i.command || "").split("\n")[0];
  if (/^[~/]|^[A-Za-z]:\\/.test(c) && !/\s/.test(c)) return c.split("/").pop();
  return i.summary || c;
};
// glass: the one file a Read/Edit/Write-style call worked on, as an absolute path (relative
// ones from the agent's folder), or null.
function toolFile(i, folder) {
  if (toolKind(i.name)?.[2] !== "file") return null;
  const c = (i.command || "").trim();
  if (!c || /[\n,]/.test(c) || /\s{2}/.test(c)) return null;
  if (c.startsWith("/")) return c;
  if (c.startsWith("~/")) return `${home()}/${c.slice(2)}`;
  return folder && !/^[a-z]+:/i.test(c) ? `${folder}/${c}` : null;
}

// glass: Open / Reveal in Finder / Copy path for a file (herdr-glass-file-menu).
function fileMenu(path, on) {
  openOverlay({ mod: "herdr-glass-file-menu", kind: "popup", width: 210, height: (on ? 1 : 3) * 31 + 10, props: { path, on } });
}

// glass: a path a tool call or reply names, made absolute (relative ones from `cwd`).
function absPath(p, cwd) {
  p = (p ?? "").trim().replace(/^["']|["']$/g, "");
  if (!p || /^[a-z][a-z0-9+.-]*:/i.test(p)) return null;
  if (p.startsWith("~/")) return `${home()}/${p.slice(2)}`;
  if (p.startsWith("/")) return p;
  return cwd && /^[\w.-]/.test(p) ? `${cwd}/${p}`.replace(/\/\.\//g, "/") : null;
}

// What a session made that a person opens: pages, documents, media, images, tables.
const OUTPUT_EXT = /\.(html?|md|markdown|pdf|mp4|mov|webm|m4a|mp3|wav|png|jpe?g|gif|webp|svg|csv|tsv|xlsx|docx|pptx|txt)$/i;
const WRITES = /^(Write|Edit|MultiEdit|NotebookEdit|apply_patch|patch|create)$/i;

const SUGGEST_PROMPT = `You suggest what a person will most likely type next to their coding agent, like the suggested replies in the Claude app. Reply with JSON only: {"suggestions": ["..."]}. Give 1 to 3 replies written as the person would type them, at most 10 words each, the most likely first. If the agent asked a question, give the likely answers. If it reported finished work, give natural next steps (for example "Open it", "Commit and push"). Never suggest something the agent already did, and nothing risky the person didn't ask about. Give an empty list when nothing is clearly useful.`;

const NAME_PROMPT = `You name a coding agent's session for a list of sessions. Reply with JSON only: {"fits": true|false, "name": "..."}. "name" is 2 to 5 words, sentence case, no quotes or ending punctuation, saying what the session is mostly about now (the work, not the folder). "fits" is true when the current name still describes it well enough; then repeat the current name.`;

function toolsLine(items) {
  const counts = new Map();
  for (const i of items) {
    const k = toolKind(i.name);
    const key = k ? `${k[1]}|${k[2]}|${k[3]}` : `used|${toolName(i.name)}|`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [...counts].map(([key, n]) => {
    const [verb, one, many] = key.split("|");
    if (verb === "used") return `used ${one}${n > 1 ? ` ×${n}` : ""}`;
    if (one === "time") return n > 1 ? `${verb} ${n} times` : verb;
    return `${verb} ${n === 1 ? (one === "agent" ? "an agent" : `a ${one}`) : `${n} ${many}`}`;
  });
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

export default class Chat extends View {
  init(_props, cx) {
    // The agent comes in props; localStorage is shared by copies with equal props.
    const p = props() ?? {};
    this.dialog = Boolean(p.overlay);
    this.term = this.dialog ? null : p.terminal ?? null;
    this.started = Boolean(p.started);
    // What the New chat form launched with; Claude doesn't log its effort.
    if (p.model || p.effort) this.chosen = { model: p.model, effort: p.effort, logged: null };
    if (shared("chat.bind")) setShared("chat.bind", null); // left by an earlier version
    this.gen = 0;
    this.heights = {}; // each row's drawn height, by key: for jumping between your messages
    this.born = Date.now();
    this.t = null;
    this.limit = PAGE;
    this.open = new Set();
    this.images = {};
    this.attach = [];
    this.pending = []; // sent, not yet in the log: { text, files, users } (users: user messages the log had then)
    this.off = 0;
    this.viewH = 0;
    this.contentH = 0;
    this.width = 600;
    this.ticks = 0;
    this.catalogs = {};
    // One pending watchFolder per folder: a watch that loses the 15-second
    // race stays open until the folder changes, so starting a new one each
    // time piles them up until Herdr's task limit stops the chat loading.
    this.watches = {};
    this.cmds = null; // the / menu's commands for this agent and folder
    this.menuSel = 0;
    this.cfg = { kind: shared("chat.kind") ?? "claude", machine: p.machine ?? null, folder: p.folder ?? null, model: null, effort: null };

    this.input = TextareaState.new({ placeholder: this.dialog ? "What should the agent do? (optional)" : "Ask anything" });
    this.input.set_auto_grow(1, 10);
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.send(cx); });
    this.input.on("paste_other", (_e, cx) => this.pasteImage(cx));
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.on("change", (_e, cx) => {
      const v = this.input.value(), e = emojify(v);
      if (e !== v) this.input.set_value(e);
      this.updateMention(cx);
      cx.notify();
    });
    this.input.focus();
    this.search = InputState.new({ placeholder: "Search this conversation" });
    this.search.on("change", (_e, cx) => { this.off = 0; cx.notify(); });
    // The message box keeps ↑/↓ for itself; while the / menu is open (its
    // wrapper is then "ChatMenu") they move the menu's highlight instead.
    try {
      cx.bind_keys([
        { keystroke: "up", action: "chat_menu_up", context: "ChatMenu > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatMenu > Input" },
        { keystroke: "up", action: "chat_menu_up", context: "ChatMenuNav > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatMenuNav > Input" },
        { keystroke: "left", action: "chat_menu_left", context: "ChatMenuNav > Input" },
        { keystroke: "right", action: "chat_menu_right", context: "ChatMenuNav > Input" },
        { keystroke: MAC ? "cmd-f" : "ctrl-f", action: "chat_search", context: "ChatRoot" },
        { keystroke: "alt-up", action: "chat_prev_msg", context: "ChatRoot" },
        { keystroke: "alt-down", action: "chat_next_msg", context: "ChatRoot" },
        { keystroke: "alt-up", action: "chat_prev_msg", context: "ChatRoot > Input" },
        { keystroke: "alt-down", action: "chat_next_msg", context: "ChatRoot > Input" },
        { keystroke: "escape", action: "chat_search_close", context: "ChatSearch" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatPanel > Input" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatMenu > Input" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatMenuNav > Input" },
        { keystroke: "up", action: "chat_menu_up", context: "ChatPanel > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatPanel > Input" },
        { keystroke: "left", action: "chat_menu_left", context: "ChatPanel > Input" },
        { keystroke: "right", action: "chat_menu_right", context: "ChatPanel > Input" },
      ]);
    } catch {}

    cx.spawn(async (cx) => {
      await fs.mkdir(`${appHome()}/${CACHE}`, { recursive: true }).catch(() => {});
      await exec("find", [`${appHome()}/${CACHE}`, "-mtime", "+7", "-type", "f", "-delete"]).catch(() => {});
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.input.focus();
        cx.notify();
      }
    });
    if (this.dialog) this.loadCatalog(this.cfg.kind, this.cfg.machine, cx);
    this.checkTimer = cx.timer.every(2000, (cx) => this.check(cx));
    this.check(cx);
  }

  terminal() {
    return terminals().find((x) => x.address === this.term) ?? null;
  }

  // The agent's tab and space, from the labels Herdr gives its terminal.
  label(name) {
    const id = this.terminal()?.labels?.[`herdr.${name}`];
    const m = machineOf(this.term);
    return id ? (m ? `${m}/${id}` : id) : null;
  }

  // This chat's pane: in the agent's tab, or the tab the agent stepped out of.
  myPane() {
    for (const tab of [this.label("tab"), chatTab(this.terminal())]) {
      const mine = tab && panes().find((p) => p.mod === "chat" && p.tab === tab);
      if (mine) return mine;
    }
    return null;
  }

  // Whether the agent's terminal is out of sight: in a tab of its own, or behind the zoomed chat.
  termHidden(mine) {
    return away(this.terminal()) || (mine.zoomed && panes().some((p) => p.terminal === this.term && p.tab === mine.tab));
  }

  // The agent's terminal has ended (its pane was closed, or it was killed).
  // Nothing closes by itself: the chat says so and offers Close chat, since
  // terminals() can briefly miss a terminal that's still running.
  ended(term) {
    if (this.dialog || !this.term || term?.state === "live") return false;
    const m = machineOf(this.term);
    return terminals().length > 0 && (!m || machines().find((x) => x.name === m)?.layout === "ready");
  }

  closeChat() {
    const own = panes().find((p) => p.pane === this.pane && p.mod === "chat") ?? panes().find((p) => p.mod === "chat" && p.focused);
    if (!own) return;
    if (panes().some((p) => p.tab === own.tab && p.pane !== own.pane)) run("pane.close", { pane: own.pane });
    else run("tab.close", { id: own.tab, confirmed: true });
  }

  // The agent's commands, once per agent and folder; the last list shows at
  // once while Claude is asked again (it takes a few seconds).
  loadCmds(term, kind, cx) {
    const folder = term?.foreground?.cwd ?? term?.cwd ?? null;
    const key = kind && folder ? `${kind}|${machineOf(this.term) ?? ""}|${folder}` : null;
    if (!key || key === this.cmdKey) return;
    this.cmdKey = key;
    try { ({ list: this.cmds, models: this.models, account: this.account, version: this.version } = JSON.parse(localStorage.getItem(`cmds2:${key}`) ?? "{}")); } catch { this.cmds = null; }
    cx.spawn(async (cx) => {
      try {
        const got = await loadCommands(kind, folder, machineOf(this.term));
        if (this.cmdKey !== key || !got.list.length) return;
        this.cmds = got.list;
        this.models = got.models;
        this.account = got.account;
        this.version = got.version;
        try { localStorage.setItem(`cmds2:${key}`, JSON.stringify(got)); } catch {}
        cx.notify();
      } catch {}
    });
  }

  // Copies text and shows a ✓ on the button `id` for a moment.
  copyOut(text, id, cx) {
    cx.spawn(async (cx) => {
      if (!(await copyText(text))) return notify({ title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 });
      this.copied = id;
      cx.notify();
      await exec("sh", ["-c", "sleep 1.5"]);
      if (this.copied === id) { this.copied = null; cx.notify(); }
    });
  }

  hover(key) {
    return (on, cx) => {
      if (on && this.hovered !== key) { this.hovered = key; cx.notify(); }
      else if (!on && this.hovered === key) { this.hovered = null; cx.notify(); }
    };
  }

  tinyButton(id, icon, tip, action, t) {
    return div().id(id).flex_none().size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
      .bg(t.background).border_1().border_color(t.border).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action)
      .child(svg(`mods/chat/icons/${icon}.svg`).size(12));
  }

  // A terminal beside the chat that isn't its agent (a shell split next to it):
  // the one focused last, else the first. Shell code blocks run there.
  shellPane() {
    const mine = this.myPane();
    if (!mine) return null;
    const shells = panes().filter((p) => p.tab === mine.tab && p.terminal && p.terminal !== this.term && !p.program?.agent && !p.status);
    const focused = shells.find((p) => p.focused);
    if (focused) this.lastConsole = focused.terminal;
    return shells.find((p) => p.terminal === this.lastConsole) ?? shells[0] ?? null;
  }

  // Runs a code block in the console: pasted and entered, like typing it there.
  runInConsole(con, code, id, cx) {
    this.ran = id;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", con.terminal, "--", shellCommands(code)]);
      if (r.code !== 0) this.error = `Couldn't run it in ${con.terminal}: ${r.stderr.trim() || "hc send failed"}`;
      await exec("sh", ["-c", "sleep 1.5"]);
      if (this.ran === id) this.ran = null;
      cx.notify();
    });
  }

  // A reply: its markdown, with each code block drawn on its own so it gets
  // a Copy button and a Play button: shell code runs in a console beside the
  // chat when one is open; otherwise Play puts the code in the message box.
  reply(e, t) {
    // glass: split once per text, not on every redraw (each scroll step redraws).
    if (e._split?.text !== e.text) e._split = { text: e.text, parts: splitCode(e.text ?? "") };
    const parts = e._split.parts;
    if (parts.length === 1 && parts[0].md != null) return div().w_full().child(this.markdown(e.key, e.text));
    return v_flex().w_full().gap(8).children(parts.map((p, n) => {
      if (p.md != null) return div().w_full().child(this.markdown(`${e.key}-${n}`, p.md));
      const id = `${e.key}-${n}`;
      const done = this.copied === id;
      const con = SHELL_LANGS.has(p.lang.toLowerCase()) ? this.frameShell() : null;
      const conName = con && ((con.program?.shell && con.program.name) || con.title || con.terminal);
      const btn = (name, icon, tip, action) => div().id(`${name}-${id}`).size(26).flex().items_center().justify_center().rounded(6)
        .cursor_pointer().bg(t.background).border_1().border_color(t.border).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action)
        .child(svg(`mods/chat/icons/${icon}.svg`).size(13));
      return div().w_full().relative()
        .child(this.markdown(id, `${p.fence}\n${p.code}\n${p.fence}`))
        .child(h_flex().absolute().top(6).right(6).gap(4).items_center()
          .when(Boolean(p.lang), (el) => el.child(div().pr(4).text_size(11).text_color(t.dim).child(p.lang)))
          .child(btn("copy", done ? "check" : "copy", done ? "Copied" : "Copy", (_e, cx) => this.copyOut(p.code, id, cx)))
          .child(con
            ? btn("play", this.ran === id ? "check" : "play", this.ran === id ? `Sent to ${conName}` : `Run in ${conName} (${con.terminal})`, (_e, cx) => this.runInConsole(con, p.code, id, cx))
            : btn("play", "play", "Put in the message box", (_e, cx) => {
              this.input.set_value("");
              this.input.replace(p.code);
              this.input.focus();
              cx.notify();
            })));
    }));
  }

  // How often each command was sent here: the menu puts those first.
  get usage() {
    if (!this._usage) { try { this._usage = JSON.parse(localStorage.getItem("cmdUsage") ?? "{}"); } catch { this._usage = {}; } }
    return this._usage;
  }

  used(name) {
    this.usage[name] = (this.usage[name] ?? 0) + 1;
    try { localStorage.setItem("cmdUsage", JSON.stringify(this.usage)); } catch {}
  }

  // The / menu while a command is typed, as the Claude app draws it. With
  // nothing typed after the /: your top skills, then submenus for all skills,
  // the model and all commands. With a word: every command that matches.
  slash() {
    if (this.dialog || !this.cmds) return null;
    // Enter's line break lands in the box (where the cursor is) before the
    // submit that reads it; a command name has none.
    const v = this.input.value().replace(/\n/g, "");
    const m = /^\/(\S*)$/.exec(v);
    if (!m || this.menuClosed === v) return null;
    if (v !== this.menuFor) { this.menuFor = v; this.menuSel = 0; if (m[1]) this.menuSub = null; }
    const cmd = (c) => ({ type: "cmd", c });
    let rows;
    if (m[1]) rows = matchCommands(this.cmds, m[1], this.usage).map(cmd);
    else {
      const skills = this.cmds.filter((c) => c.kind === "skill" || c.kind === "plugin");
      const others = this.cmds.filter((c) => c.kind !== "skill" && c.kind !== "plugin");
      if (this.menuSub === "skills") rows = [{ type: "back", label: "All skills" }, ...skills.map(cmd)];
      else if (this.menuSub === "commands") rows = [{ type: "back", label: "All commands" }, ...others.map(cmd)];
      else if (this.menuSub === "model") rows = [{ type: "back", label: "Model" }, ...(this.models ?? []).map((md) => ({ type: "model", m: md }))];
      else if (this.menuSub === "resume") rows = [{ type: "back", label: "Resume a conversation" },
        ...(this.sessions ?? []).map((x) => ({ type: "session", s: x }))];
      else if (this.menuSub === "permissions") rows = [{ type: "back", label: "Permission mode" }, ...modesOf(this.current().kind).map((x) => ({ type: "mode", mode: x }))];
      else {
        const top = [...skills].sort((x, y) => (this.usage[y.name] ?? 0) - (this.usage[x.name] ?? 0)).slice(0, 3);
        rows = [
          ...(skills.length ? [{ type: "header", label: "Skills" }, ...top.map(cmd)] : []),
          ...(skills.length > 3 ? [{ type: "sub", id: "skills", label: "All skills", icon: "scroll" }] : []),
          { type: "sep" },
          ...(this.models?.length ? [{ type: "sub", id: "model", label: "Model", icon: "model", detail: modelName(this.current().cat?.models, this.current().model) }] : []),
          { type: "sep" },
          { type: "sub", id: "commands", label: "All commands", icon: "terminal" },
        ];
      }
    }
    const pickable = rows.filter((r) => r.type !== "header" && r.type !== "sep" && r.type !== "back");
    if (!pickable.length && this.menuSub !== "resume") return null;
    this.menuSel = Math.min(this.menuSel, pickable.length - 1);
    return { rows, pickable, sel: this.menuSel, nav: !m[1] };
  }

  // The : menu, as in Slack: after a colon and two letters, the emoji whose
  // names match, to pick one in place of what's typed.
  updateEmoji(cx) {
    const v = this.input.value().replace(/\n/g, "");
    const m = !this.dialog && !this.slash() && this.emojiClosed !== v ? /(^|\s):([a-z0-9_+\-]{2,})$/i.exec(v) : null;
    if (!m) { this.emoji = null; return; }
    if (this.emoji?.v === v) return;
    cx.spawn(async (cx) => {
      const items = await emojiMatches(m[2], this.emojiUsage);
      if (this.input.value().replace(/\n/g, "") !== v) return;
      this.emoji = items.length ? { v, start: v.length - m[2].length - 1, query: m[2], items, sel: 0 } : null;
      cx.notify();
    });
  }

  emojiMenu() {
    const e = this.emoji;
    return e && e.v === this.input.value().replace(/\n/g, "") ? e : null;
  }

  get emojiUsage() {
    if (!this._emojiUsage) { try { this._emojiUsage = JSON.parse(localStorage.getItem("emojiUsage") ?? "{}"); } catch { this._emojiUsage = {}; } }
    return this._emojiUsage;
  }

  pickEmoji(x, cx) {
    const e = this.emojiMenu();
    if (!e || !x) return;
    this.emojiUsage[x.char] = (this.emojiUsage[x.char] ?? 0) + 1;
    try { localStorage.setItem("emojiUsage", JSON.stringify(this.emojiUsage)); } catch {}
    this.emoji = null;
    this.input.set_value("");
    this.input.replace(e.v.slice(0, e.start) + x.char + " ");
    this.input.focus();
    cx.notify();
  }

  // The @ menu, as in Claude and ChatGPT: after an @, the files and folders
  // of the agent's project whose paths match, to mention one by its path.
  updateMention(cx) {
    const v = this.input.value().replace(/\n/g, "");
    const m = !this.dialog && !this.slash() && this.mentionClosed !== v ? /(^|\s)@([^\s@]*)$/.exec(v) : null;
    if (!m) { this.mention = null; return; }
    const term = this.terminal();
    const folder = term?.foreground?.cwd ?? term?.cwd;
    if (!folder) return;
    const show = () => {
      const q = m[2].toLowerCase();
      const files = this.fileList?.paths ?? [];
      const score = (p) => {
        const l = p.toLowerCase(), base = l.split("/").filter(Boolean).pop() ?? l;
        return !q ? 0 : base.startsWith(q) ? 0 : base.includes(q) ? 1 : l.includes(q) ? 2 : 9;
      };
      const items = files.map((p) => [score(p), p]).filter(([sc]) => sc < 9).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1])).slice(0, 50).map(([, p]) => p);
      this.mention = { v, start: v.length - m[2].length - 1, query: m[2], items, sel: 0, loading: !this.fileList };
    };
    show();
    // The project's files: git's list (or a walk outside git), every 30 s at most.
    if (this.fileList?.folder !== folder || Date.now() - this.fileList.at > 30000) {
      if (this.listing) return;
      this.listing = true;
      cx.spawn(async (cx) => {
        const r = await exec("sh", ["-c", `cd "$1" 2>/dev/null || exit 0
          { git ls-files -co --exclude-standard 2>/dev/null || find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*' 2>/dev/null | sed 's|^./||'; } | head -20000`, "sh", folder], { on: machineOf(this.term) }).catch(() => ({ stdout: "" }));
        const files = r.stdout.split("\n").filter(Boolean);
        const dirs = new Set();
        for (const f of files) { const parts = f.split("/"); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/"); }
        this.fileList = { folder, at: Date.now(), paths: [...dirs, ...files] };
        this.listing = false;
        if (this.mention) this.updateMention(cx);
        cx.notify();
      });
    }
  }

  mentionMenu() {
    const e = this.mention;
    return e && e.v === this.input.value().replace(/\n/g, "") && (e.items.length || e.loading) ? e : null;
  }

  pickMention(path, cx) {
    const e = this.mentionMenu();
    if (!e || !path) return;
    this.mention = null;
    this.input.set_value("");
    this.input.replace(e.v.slice(0, e.start) + "@" + path + (path.endsWith("/") ? "" : " "));
    this.input.focus();
    cx.notify();
  }

  mentionView(t) {
    const e = this.mentionMenu();
    const ROWS = 8;
    const start = Math.max(0, Math.min(e.sel - Math.floor(ROWS / 2), e.items.length - ROWS));
    return h_flex().w_full().max_w(900).child(v_flex().id("mention-menu").w(520).p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(MENU_BG).shadow_md()
      .child(div().px(10).pt(4).pb(4).text_size(11).font_semibold().text_color(t.dim).child(e.loading && !e.items.length ? "Looking for files…" : e.query ? `Files matching "${e.query}"` : "Files in this project"))
      .children(e.items.slice(start, start + ROWS).map((p, n) => {
        const i = start + n, dir = p.endsWith("/");
        const parts = p.replace(/\/$/, "").split("/"), base = parts.pop(), where = parts.join("/");
        return h_flex().id(`men-${i}`).px(10).py(5).gap(8).rounded(8).items_center().cursor_pointer()
          .bg(i === e.sel ? t.selected : MENU_BG)
          .on_hover((on, cx) => { if (on && e.sel !== i) { e.sel = i; cx.notify(); } })
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => this.pickMention(p, cx))
          .child(svg(`mods/files/${dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.dim))
          .child(div().flex_none().text_size(13).text_color(t.foreground).child(base + (dir ? "/" : "")))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(where));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(11).text_color(t.dim).child("↑↓ choose · Tab or Enter pick · Esc close")));
  }

  emojiView(t) {
    const e = this.emojiMenu();
    const ROWS = 8;
    const start = Math.max(0, Math.min(e.sel - Math.floor(ROWS / 2), e.items.length - ROWS));
    return h_flex().w_full().max_w(900).child(v_flex().id("emoji-menu").w(380).p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(MENU_BG).shadow_md()
      .child(div().px(10).pt(4).pb(4).text_size(11).font_semibold().text_color(t.dim).child(`Emoji matching ":${e.query}"`))
      .children(e.items.slice(start, start + ROWS).map((x, n) => {
        const i = start + n;
        return h_flex().id(`emo-${i}`).px(10).py(5).gap(10).rounded(8).items_center().cursor_pointer()
          .bg(i === e.sel ? t.selected : MENU_BG)
          .on_hover((on, cx) => { if (on && e.sel !== i) { e.sel = i; cx.notify(); } })
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => this.pickEmoji(x, cx))
          .child(div().w(24).flex_none().text_size(18).child(x.char))
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(i === e.sel ? t.foreground : t.muted).child(`:${x.name}:`));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(11).text_color(t.dim).child("↑↓ choose · Tab or Enter pick · Esc close")));
  }

  // The panel takes the keys while the message box is empty.
  panelLive() {
    return Boolean(this.panel?.seen) && !this.input.value().replace(/\n/g, "").trim();
  }

  menuKey(e, cx) {
    const mm = this.mentionMenu();
    if (mm) {
      const k = e.keystroke;
      if ((k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") && mm.items.length) mm.sel = (mm.sel + (k === "up" || k === "ctrl-p" ? -1 : 1) + mm.items.length) % mm.items.length;
      else if (k === "tab" || k === "enter") return this.pickMention(mm.items[mm.sel], cx);
      else if (k === "escape") { this.mentionClosed = mm.v; this.mention = null; }
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    const em = this.emojiMenu();
    if (em) {
      const k = e.keystroke;
      if (k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") em.sel = (em.sel + (k === "up" || k === "ctrl-p" ? -1 : 1) + em.items.length) % em.items.length;
      else if (k === "tab" || k === "enter") return this.pickEmoji(em.items[em.sel], cx);
      else if (k === "escape") { this.emojiClosed = em.v; this.emoji = null; }
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (!this.slash() && this.panelLive()) {
      const map = { up: "up", down: "down", left: "left", right: "right", tab: "tab", escape: "esc" };
      if (map[e.keystroke]) { this.panelKeys(map[e.keystroke]); cx.stop_propagation(); return cx.notify(); }
    }
    const m = this.slash();
    if (!m) return;
    const k = e.keystroke;
    if (k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") {
      const d = k === "up" || k === "ctrl-p" ? -1 : 1;
      this.menuSel = (m.sel + d + m.pickable.length) % m.pickable.length;
    } else if (k === "tab" || k === "enter") this.choose(m.pickable[m.sel], cx);
    else if (k === "right" && m.pickable[m.sel]?.type === "sub") this.choose(m.pickable[m.sel], cx);
    else if ((k === "left" || k === "escape") && this.menuSub) { this.menuSub = null; this.menuSel = 0; }
    else if (k === "escape") this.menuClosed = this.input.value().replace(/\n/g, "");
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // A pick from the menu. A command goes into the message box as a chip, to
  // add what it takes and send; it isn't sent yet, as in the Claude app.
  choose(row, cx) {
    if (!row) return;
    if (row.type === "sub") { this.menuSub = row.id; this.menuSel = 0; return cx.notify(); }
    if (row.type === "model") { this.input.set_value(""); this.menuSub = null; this.applyModel(row.m.id, null, cx); return cx.notify(); }
    if (row.type === "session") { this.input.set_value(""); this.menuSub = null; this.deliverCommand(`/resume ${row.s.id}`, cx); return cx.notify(); }
    if (row.type === "mode") { this.input.set_value(""); this.menuSub = null; this.setMode(row.mode, cx); return cx.notify(); }
    const c = row.c;
    this.menuSub = null;
    this.input.set_value("");
    this.input.replace_with_token({ id: `cmd:${c.name}`, text: `/${c.name}`, label: `/${c.label ?? c.name}` });
    this.input.replace(" ");
    this.input.focus();
    cx.notify();
  }

  // Commands the chat answers itself, as the Claude app does; false sends it on.
  hostCommand(cmd, args, cx) {
    const clear = () => { this.input.set_value(""); return true; };
    if (cmd.action === "model" && !args && this.models?.length) return this.openSub("model");
    if ((cmd.action === "model" || cmd.action === "effort") && !args) { this.showModels = true; return clear(); }
    if (cmd.action === "help") { this.openSub("commands"); return true; }
    if (cmd.action === "diff") {
      run("layout.select", { stack: "panel-body", child: "changes" });
      run("layout.show", { id: "panel" });
      return clear();
    }
    if (cmd.action === "copy") {
      const n = Number(args) || 1;
      const said = (this.t?.entries ?? []).filter((x) => x.kind === "assistant");
      const text = said[said.length - n]?.text;
      if (text) copyText(text).then((ok) => notify(ok ? { title: "Copied", body: n > 1 ? `Response ${n} from the end` : "Last response", timeout: 2000 }
        : { title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 }));
      else notify({ title: "Nothing to copy yet", timeout: 2000 });
      return clear();
    }
    if (cmd.action === "permissions" && !args && this.current().kind) {
      this.readMode(cx);
      return this.openSub("permissions");
    }
    if (cmd.action === "resume" && !args && this.current().kind) {
      this.sessions = null;
      const term = this.terminal(), mine = sessionOf(this.file) ?? threadOf(this.file);
      const folder = term?.foreground?.cwd ?? term?.cwd ?? "";
      cx.spawn(async (cx) => {
        const list = this.current().kind === "codex"
          ? ((await codexCalls(folder, [["thread/list", { cwd: folder, limit: 40, sourceKinds: ["cli", "vscode", "exec", "appServer"] }]], machineOf(this.term)).catch(() => [null]))[0]?.data ?? [])
            .map((x) => ({ id: x.id, title: (x.name ?? x.preview ?? "").split("\n")[0], at: (x.updatedAt ?? 0) * 1000 }))
          : await listSessions(folder, machineOf(this.term)).catch(() => []);
        this.sessions = list.filter((x) => x.id !== mine).map((x) => ({ ...x, when: ago(x.at) }));
        cx.notify();
      });
      return this.openSub("resume");
    }
    return false;
  }

  // Opens one of the / menu's submenus on its own: /model, /resume, /permissions.
  openSub(id) {
    this.input.set_value("/");
    this.input.set_selected_range({ start: 1, end: 1 });
    this.menuFor = "/";
    this.menuClosed = null;
    this.menuSub = id;
    this.menuSel = 0;
    this.input.focus();
    return true;
  }

  // A command typed for the agent on the user's behalf.
  deliverCommand(text, cx) {
    cx.spawn(async (cx) => this.deliver(text, [], cx));
  }

  // Claude Code shows its permission mode in its footer; Codex's is what the
  // log last said.
  readMode(cx) {
    if (this.current().kind !== "claude") return;
    cx.spawn(async (cx) => {
      const r = await hc(["read", this.term, "--lines", "3"]).catch(() => null);
      if (r) { this.mode = { id: modeOf(r.stdout), logged: this.t?.mode }; cx.notify(); }
    });
  }

  // Claude Code switches permission mode with shift+tab, in a cycle: press it
  // until the terminal's footer shows the mode picked. Codex picks one from its
  // /permissions list, by the number in front of it.
  setMode(mode, cx) {
    const kind = this.current().kind;
    this.mode = { id: mode.id, logged: this.t?.mode };
    cx.spawn(async (cx) => {
      const sleep = (s) => exec("sh", ["-c", `sleep ${s}`]);
      if (kind === "codex") {
        await hc(["send", this.term, "/permissions"]);
        for (let i = 0; i < 15; i++) {
          await sleep(0.3);
          const lines = (await hc(["read", this.term, "--lines", "20"])).stdout.split("\n");
          const row = lines.map((l) => /^\s*(?:›\s*)?(\d)\.\s+(.*)$/.exec(l)).find((m) => m && mode.match.test(m[2]));
          if (row) { await hc(["keys", this.term, row[1]]); return cx.notify(); }
        }
        await hc(["keys", this.term, "esc"]);
        this.mode = null;
        notify({ title: `Codex didn't offer ${mode.label}`, body: "Pick it with /permissions in its terminal", level: "warning", timeout: 5000 });
        return cx.notify();
      }
      for (let i = 0; i < 6; i++) {
        const screen = (await hc(["read", this.term, "--lines", "3"])).stdout;
        if (modeOf(screen) === mode.id) break;
        await hc(["keys", this.term, "shift+tab"]);
        await sleep(0.35);
      }
      // Not every mode is in the cycle (bypass needs a flag at launch): say where it ended up.
      this.readMode(cx);
    });
  }

  // The command at the start of the message: a chip, or typed out.
  typedCommand() {
    const name = /^\/(\S+)/.exec(this.input.value().trim())?.[1];
    return name ? (this.cmds ?? []).find((c) => c.name === name || c.aliases.includes(name)) ?? null : null;
  }

  // The terminal's own picker or panel, shown in the chat while it's open: its
  // choices to click, or its screen, with the keys it takes. `maybe`: a command
  // that may only print; the panel shows only if a picker turns up.
  openPanel(command, cx, maybe = false) {
    const panel = { command, screen: "", q: null, seen: false, gone: 0, maybe, at: Date.now() };
    this.panel = panel;
    cx.spawn(async (cx) => {
      while (this.panel === panel) {
        await exec("sh", ["-c", "sleep 0.4"]);
        if (this.panel !== panel) break;
        const r = await hc(["read", this.term, "--lines", "40"]).catch(() => null);
        const screen = r?.stdout ?? "";
        const tail = screen.split("\n").slice(-30).join("\n");
        const open = DIALOG.test(tail);
        if (open) { panel.seen = true; panel.gone = 0; if (panel.closing && Date.now() - panel.closing > 1500) panel.closing = null; }
        else panel.gone++;
        // Closed once its hints go away, or never opened (the command just ran).
        if ((panel.seen && panel.gone >= (panel.closing ? 1 : 2)) || (!panel.seen && Date.now() - panel.at > (maybe ? 2500 : 6000))) { this.panel = null; cx.notify(); break; }
        panel.screen = screen;
        panel.q = open ? parsePrompt(tail) : null;
        cx.notify();
      }
    });
  }

  panelKeys(...keys) {
    if (this.panel) {
      this.panel.gone = 0; this.panel.at = Date.now();
      this.panel.closing = keys.includes("esc") ? Date.now() : null;
    }
    hc(["keys", this.term, ...keys]);
  }

  // The panel over the message box.
  panelView(t) {
    const P = this.panel;
    // Gone at once on Esc; back if the picker only stepped back a level.
    if (!P || (!P.seen && P.maybe) || (P.closing && Date.now() - P.closing < 1500)) return null;
    const mono = settings().font_family;
    const key = (k, label) => div().id(`pk-${k}`).px(9).py(4).rounded(6).cursor_pointer().bg(t.raised).text_size(12)
      .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { this.panelKeys(k); cx.notify(); }).child(label);
    // The dialog's own lines: from the last rule above the bottom of the screen.
    const lines = P.screen.split("\n");
    let end = lines.length;
    while (end > 0 && !lines[end - 1].trim()) end--;
    let top = Math.max(0, end - 26);
    for (let i = end - 2; i > end - 30 && i > 0; i--) if (/^\s*[─━▔▁═]{8,}\s*$/.test(lines[i])) { top = i + 1; break; }
    const shown = lines.slice(top, end).filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
    const q = P.q;
    return h_flex().w_full().justify_center().child(v_flex().id("term-panel").w_full().max_w(900).p(12).gap(10).rounded(14)
      .border_1().border_color(t.accent).bg(MENU_BG).shadow_md()
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/chat/icons/terminal.svg").size(14).text_color(t.dim))
        .child(div().flex_1().text_size(12.5).font_semibold().child(P.seen ? `${P.command} · in the terminal` : `${P.command} · opening…`))
        .child(this.button("panel-close", "Close", (_e, cx) => { this.panelKeys("esc"); this.panel = null; cx.notify(); }, t)))
      .when(Boolean(q), (el) => el
        .when(Boolean(q.question), (d) => d.child(div().text_size(12.5).child(this.markdown("panel-q", q.question))))
        .child(v_flex().gap(5).children(q.options.map((o, n) =>
          h_flex().id(`po-${n}`).px(12).py(7).gap(10).rounded(8).cursor_pointer().border_1()
            .border_color(n === q.selected ? t.accent : t.border).bg(n === q.selected ? t.selected : t.surface)
            .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.panelKeys(...choose(q.selected, n)); cx.notify(); })
            .child(div().flex_1().text_size(12.5).child(o))))))
      .when(!q && shown.length > 0, (el) => el.child(div().id("panel-screen").max_h(360).overflow_y_scrollbar().text_size(11.5).text_color(t.foreground)
        .when(Boolean(mono), (d) => d.font_family(mono))
        .child(this.markdown("panel-screen", fenced(shown.join("\n"))))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .child(key("up", "↑")).child(key("down", "↓")).child(key("left", "←")).child(key("right", "→"))
        .child(key("tab", "Tab")).child(key("space", "Space")).child(key("enter", "Enter")).child(key("esc", "Esc"))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child("With the message box empty, arrows, Tab, Enter and Esc go to it"))));
  }

  setTerm(address, cx) {
    this.term = address;
    this.sig = null;
    this.file = null;
    this.t = null;
    this.chosen = null;
    this.gen++;
    this.check(cx);
    cx.notify();
  }

  loadCatalog(kind, machine, cx) {
    const key = `${kind}@${machine ?? ""}`;
    if (this.catalogs[key]) return this.catalogs[key];
    this.catalogs[key] = { models: [], loading: true };
    cx.spawn(async (cx) => {
      try { this.catalogs[key] = await catalog(kind, machine); } catch { this.catalogs[key] = { models: [] }; }
      cx.notify();
    });
    return this.catalogs[key];
  }

  // Follows the terminal: which agent runs there, which log it writes, and
  // what it shows while waiting for the person.
  // While the agent's terminal is away from the chat (Hide terminal), its own
  // tab stays out of sight: going there (the Agents list, a toast) shows the
  // chat instead, and whatever brings the tab back (a finished reply) puts it
  // away again. Called from render too, so the switch is immediate.
  keepAway() {
    const term = this.terminal();
    const own = away(term) && spaces().flatMap((s) => s.tabs).find((x) => x.id === this.label("tab"));
    const mine = own && this.myPane();
    if (!own || !mine) return;
    if (own.active) {
      if (this.redirected === own.id) return;
      this.redirected = own.id;
      run("tab.select", { id: mine.tab });
      run("pane.focus", { pane: mine.pane });
      return;
    }
    this.redirected = null;
    // Once per few seconds: render runs again before the settle shows.
    if (!own.settled && term.status !== "blocked" && !(Date.now() - (this.settled?.[own.id] ?? 0) < 3000)) {
      this.settled = { [own.id]: Date.now() };
      run("tab.settle", { id: own.id });
    }
  }

  // glass: the session's folders and files, as paths its tool calls touched, oldest first.
  touched() {
    const term = this.terminal();
    const cwd = term?.foreground?.cwd ?? term?.cwd ?? null;
    const out = [];
    for (const e of this.t?.entries.slice(-400) ?? []) {
      if (e.kind !== "tools") continue;
      for (const i of e.items) {
        const kind = toolKind(i.name)?.[2], c = i.command || "";
        if (kind === "file") for (const p of c.split(", ")) { const a = absPath(p, cwd); if (a) out.push(a); }
        else if (kind === "command") {
          for (const m of c.matchAll(/(?:^|[;&|(]\s*|\s)(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g)) { const a = absPath(m[1], cwd); if (a) out.push(a); }
          for (const m of c.matchAll(/\s-C\s+("[^"]+"|[^\s;&|)]+)/g)) { const a = absPath(m[1], cwd); if (a) out.push(a); }
          for (const m of c.matchAll(/(?:^|[\s"'=(])((?:~|\/Users)\/[^\s"'`;|&()<>]+)/g)) { const a = absPath(m[1], cwd); if (a) out.push(a); }
        }
      }
    }
    return out;
  }

  // glass: the project folder the session mostly works in: the one its recent tool calls
  // touch most (its own folder counts a little extra), as the sidebar groups sessions.
  mainFolder() {
    const term = this.terminal();
    const own = projectOf(term?.foreground?.cwd ?? term?.cwd);
    const counts = new Map(), last = new Map();
    const add = (proj, w, n) => {
      const name = proj?.split("/").pop();
      if (!name || name.startsWith(".") || name === "Library") return;
      counts.set(proj, (counts.get(proj) ?? 0) + w);
      last.set(proj, n);
    };
    if (own) add(own, 3, -1);
    this.touched().slice(-120).forEach((p, n) => {
      const proj = projectOf(p);
      if (proj && containers().some((c) => proj.startsWith(c + "/"))) add(proj, 1, n);
    });
    let best = null;
    for (const [p, c] of counts) if (!best || c > counts.get(best) || (c === counts.get(best) && last.get(p) > last.get(best))) best = p;
    return best && (counts.get(best) >= 3 || !own) ? best : own;
  }

  // glass: what the session made, newest first: files its tools wrote and files its replies
  // point at, of the kinds a person opens.
  outputs() {
    const term = this.terminal();
    const cwd = term?.foreground?.cwd ?? term?.cwd ?? null;
    const seen = new Map();
    let n = 0;
    const add = (p) => {
      if (!p) return;
      p = p.replace(/[.,:;)\]]+$/, "");
      if (p.startsWith("file://")) { try { p = decodeURIComponent(p.slice(7)); } catch { return; } }
      const a = absPath(p, cwd);
      if (!a || !OUTPUT_EXT.test(a)) return;
      seen.delete(a);
      seen.set(a, n++);
    };
    for (const e of this.t?.entries ?? []) {
      if (e.kind === "tools") { for (const i of e.items) if (WRITES.test(i.name)) for (const p of (i.command || "").split(", ")) add(p); }
      else if (e.kind === "assistant") {
        for (const m of (e.text ?? "").matchAll(/\]\(([^)\s]+)\)/g)) add(m[1]);
        for (const m of (e.text ?? "").matchAll(/(?:^|[\s`"'(])((?:~|\/Users|\/private|\/tmp)\/[^\s`"'<>)]+)/g)) add(m[1]);
      }
    }
    return [...seen.keys()].reverse().slice(0, 80);
  }

  // glass: shares the session's folder and outputs with the sidebar, tab bar and Outputs panel.
  publish() {
    if (this.dialog || !this.term || !this.t) return;
    const local = !machineOf(this.term);
    const folder = local ? this.mainFolder() : null;
    if (folder !== this.folderSent) { this.folderSent = folder; setShared(`glass.folder:${this.term}`, folder ? { path: folder } : null); }
    const outs = local ? this.outputs() : [];
    const json = JSON.stringify(outs);
    if (json !== this.outputsSent) { this.outputsSent = json; setShared(`glass.outputs:${this.term}`, outs); }
  }

  // glass: is this chat on screen: its tab shown in the shown space, the window visible.
  onScreen(mine = this.myPane()) {
    if (!mine || !appWindow()?.visible) return false;
    const space = spaces().find((s) => s.active);
    return Boolean(space?.tabs?.some((x) => x.id === mine.tab && x.active));
  }

  // glass: one-tap next steps, as the Claude app suggests them: asked for once per finished
  // reply, when the chat is on screen.
  suggestNext(cx) {
    if (this.dialog || !this.t || !this.term || this.pending.length || this.idleAsk) return;
    const term = this.terminal();
    if (!["idle", "done"].includes(term?.status)) return;
    const ents = this.t.entries;
    const last = [...ents].reverse().find((e) => e.kind === "assistant" || e.kind === "user");
    if (!last || last.kind !== "assistant" || this.suggest?.key === last.key || !this.onScreen()) return;
    const asked = [...ents].reverse().find((e) => e.kind === "user" && !e.command)?.text ?? "";
    this.suggest = { key: last.key, items: [] };
    cx.spawn(async (cx) => {
      const r = replyJSON(await askAI(SUGGEST_PROMPT, `The person's last message:\n${asked.slice(-1500)}\n\nThe agent's reply:\n${(last.text ?? "").slice(-3500)}`));
      const items = (Array.isArray(r?.suggestions) ? r.suggestions : []).filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, 3);
      if (this.suggest?.key === last.key) { this.suggest = { key: last.key, items }; cx.notify(); }
    });
  }

  // The suggestions for the reply now at the bottom, if it's still the latest.
  suggestions() {
    const last = this.t && [...this.t.entries].reverse().find((e) => e.kind === "assistant" || e.kind === "user");
    return last && this.suggest?.key === last.key && !this.pending.length ? this.suggest.items : [];
  }

  // glass: names the session's tab after what it's about, and again when that changes
  // (checked every few messages), unless the person gave the tab a name of their own.
  autoName(cx) {
    if (this.dialog || !this.t || this.naming || !this.term) return;
    const term = this.terminal();
    if (!["idle", "done"].includes(term?.status)) return;
    const mine = this.myPane();
    const tab = mine && spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === mine.tab);
    if (!tab) return;
    const key = `glass.autoname:${tab.id}`, auto = shared(key);
    if (tab.named && tab.name !== auto?.name) return;
    const users = this.t.entries.filter((e) => e.kind === "user" && !e.command && e.text);
    const n = users.length;
    if (!n || (auto && n - (auto.at ?? 0) < 4)) return;
    this.naming = true;
    cx.spawn(async () => {
      try {
        const current = tab.named ? tab.name : this.t.title || "";
        const asked = [...new Set([users[0], ...users.slice(-8)])].map((e) => "- " + e.text.replace(/\s+/g, " ").slice(0, 240)).join("\n");
        const r = replyJSON(await askAI(NAME_PROMPT, `Current name: ${current || "(none)"}\nWhat the person asked, oldest first:\n${asked}`));
        const name = typeof r?.name === "string" ? r.name.trim().replace(/^["']|["'.]$/g, "").slice(0, 60) : "";
        if (!r) return;
        if (name && (!r.fits || !tab.named) && name !== tab.name) {
          run("tab.rename", { id: tab.id, name });
          setShared(key, { name, at: n });
        } else setShared(key, { name: tab.named ? tab.name : null, at: n });
      } finally { this.naming = false; }
    });
  }

  // glass: Herdr counts a finished agent as looked at only when its terminal has focus,
  // and with a chat that's hidden: the dot stayed "done". Looking at the chat (its pane
  // focused, the window on screen) records the turn as seen, as focusing the terminal does.
  markSeen(term, mine) {
    // The window's focused pane, not just the one focused within its tab.
    if (!term || !mine || focused()?.pane !== mine.pane || !appWindow()?.visible) return;
    const turn = term.turn ?? 0;
    const seen = Number(term.labels?.["herdr.seen"] ?? 0);
    if (turn <= seen || term.status === "working" || this.seenTurn === `${this.term}:${turn}`) return;
    if (!agents().some((a) => a.address === this.term && a.status === "done")) return;
    this.seenTurn = `${this.term}:${turn}`;
    // hc resolves with a non-zero code rather than rejecting: retry on the next check then.
    hc(["label", this.term, `herdr.seen=${turn}`]).then((r) => { if (r.code !== 0) this.seenTurn = null; }, () => { this.seenTurn = null; });
  }

  check(cx) {
    this.checked = Date.now();
    const term = this.terminal();
    const mine = this.myPane();
    if (mine) this.pane = mine.pane;
    this.keepAway();
    this.markSeen(term, mine);
    if (this.typing && !this.idleAsk && term?.status !== "blocked") this.typing = false;
    this.publish();
    this.suggestNext(cx);
    this.autoName(cx);
    const kind = agentKind(term);
    this.loadCmds(term, kind, cx);
    // A loop that went quiet has stopped (a reload of the mod ends its tasks
    // but keeps the chat): start it again rather than freeze the chat.
    const quiet = (since, ms) => Date.now() - (since ?? 0) > ms;
    if (this.file && kind && quiet(this.beat, 60000)) this.start(this.file, machineOf(this.term), kind, cx);
    if (this.locating && quiet(this.locating, 60000)) this.locating = null;
    const sig = term && kind ? `${kind}:${term.foreground?.pid}` : null;
    this.ticks++;
    if (sig && !this.locating && (sig !== this.sig || this.ticks % 3 === 0 || !this.file)) {
      this.locating = Date.now();
      cx.spawn(async (cx) => {
        try {
          const file = await locate(term, kind);
          this.sig = sig;
          if (file && file !== this.file) this.start(file, machineOf(this.term), kind, cx);
          this.missing = !file && !this.file;
        } catch (e) {
          this.error = String(e?.message ?? e);
        }
        this.locating = null;
        cx.notify();
      });
    }
    if (kind) this.loadCatalog(kind, machineOf(this.term), cx);

    // Questions only the terminal shows: a permission prompt, or one asked
    // before the agent reports anything (trusting a new folder). An agent that
    // already reports a status has started: until its log loads, its screen
    // is the conversation, and a numbered list there isn't a question.
    const started = ["working", "idle", "done"].includes(term?.status);
    if (term?.status === "blocked" || (term && !this.t && term.state === "live" && !started)) {
      this.idleAsk = null;
      cx.spawn(async (cx) => {
        const r = await hc(["read", this.term, "--lines", "40"]);
        this.screen = r.stdout.replace(/\s+$/, "");
        this.trustFolder();
        cx.notify();
      });
    } else if (this.t && ["idle", "done"].includes(term?.status) && !this.panelLive()) {
      // A menu the agent opens on its own once a turn ends (an offer, a setup
      // form) doesn't report "blocked": only the screen shows it.
      cx.spawn(async (cx) => {
        const r = await hc(["read", this.term, "--lines", "40"]);
        const screen = r.stdout.replace(/\s+$/, "");
        const ask = menuAtBottom(screen);
        if (!ask && !this.idleAsk) return;
        if (!ask && this.error === ASK_FIRST) this.error = null;
        this.idleAsk = ask;
        this.screen = ask ? screen : null;
        cx.notify();
      });
    } else if (this.screen) {
      this.screen = null;
      this.idleAsk = null;
      cx.notify();
    }
  }

  // The folder was picked in the New chat form, so trusting it is already
  // decided: answer the agent's trust question for it, once, before it starts.
  // Only a "Yes ... trust" choice; permission prompts are left to the person.
  trustFolder() {
    if (!this.started || this.trusted || this.t) return;
    const q = parsePrompt(this.screen);
    const yes = q ? q.options.findIndex((o) => /^(yes\b.*\btrust|trust and continue)/i.test(o)) : -1;
    if (yes < 0) return;
    this.trusted = true;
    this.screen = null;
    hc(["keys", this.term, ...choose(q.selected, yes)]);
  }

  start(file, on, kind, cx) {
    const gen = ++this.gen;
    this.file = file;
    this.t = new Transcript(kind);
    this.limit = PAGE;
    this.off = 0;
    this.error = null;
    const tail = new Tail(file, on);
    const dir = file.slice(0, file.lastIndexOf("/"));
    this.beat = Date.now();
    cx.spawn(async (cx) => {
      while (gen === this.gen) {
        this.beat = Date.now();
        try {
          const lines = await tail.read();
          if (gen !== this.gen) return;
          this.truncated = tail.truncated;
          if (lines.length) {
            for (const l of lines) this.t.feed(l);
            this.grew = true;
            this.cacheShown(cx);
            this.nameSpace();
            cx.notify();
          }
          if (this.error) { this.error = null; cx.notify(); }
        } catch (e) {
          this.error = String(e?.message ?? e);
          cx.notify();
        }
        if (on) await sleep(cx, 1500);
        else {
          const w = (this.watches[dir] ??= watchFolder(dir).catch(() => sleep(cx, 3000)).finally(() => {
            if (this.watches[dir] === w) delete this.watches[dir];
          }));
          await Promise.race([w, sleep(cx, 15000)]);
        }
      }
    });
  }

  // A space this chat started is named after the conversation.
  nameSpace() {
    if (!this.started || this.named || !this.t?.title) return;
    const id = this.label("space");
    if (!id) return;
    this.named = true;
    if (!spaces().find((s) => s.id === id)?.named) run("space.rename", { id, name: this.t.title.slice(0, 40) });
  }

  userCount() {
    return (this.t?.entries ?? []).filter((e) => e.kind === "user").length;
  }

  // Sent messages leave the queue once the log records them: a user message
  // added since, with the same text (files only: any new one).
  settle() {
    const users = (this.t?.entries ?? []).filter((e) => e.kind === "user");
    // One the log never matched goes once the agent has been idle a while.
    const busy = ["working", "blocked"].includes(this.terminal()?.status);
    this.pending = this.pending.filter((p) => busy || Date.now() - p.at < 15000);
    const used = new Set();
    this.pending = this.pending.filter((p) => {
      const i = users.findIndex((u, n) => n >= p.users && !used.has(n) && (p.text ? Boolean(u.text?.includes(p.text.slice(0, 60))) : true));
      if (i < 0) return true;
      used.add(i);
      return false;
    });
  }

  // Whether Claude Code still holds this message in its queue (its log says).
  inQueue(p) {
    return (this.t?.queue ?? []).some((q) => (p.text ? q.includes(p.text.slice(0, 60)) : q !== ""));
  }

  // Claude Code's own queue keys. A queued message steers by itself: Claude
  // reads it at its next step. ctrl+enter stops the turn and sends it now; up
  // takes every queued message back into its input, which is cleared line by
  // line here, and they come back to the message bar to edit.
  sendNow() {
    hc(["keys", this.term, "ctrl+enter"]);
  }

  editQueued() {
    const taken = (this.t?.queue ?? []).filter(Boolean);
    const lines = taken.join("\n").split("\n").length;
    hc(["keys", this.term, "up", ...Array(lines).fill(["ctrl+u", "backspace"]).flat()]);
    this.pending = this.pending.filter((x) => !this.inQueue(x));
    if (this.t) this.t.queue = [];
    const draft = this.input.value().trim();
    this.input.set_value([...taken, draft].filter(Boolean).join("\n"));
    this.input.focus();
  }

  queued(p, i, t) {
    const status = this.terminal()?.status;
    const claude = (this.t?.kind ?? agentKind(this.terminal())) === "claude";
    const waiting = (status === "working" || status === "blocked") && this.inQueue(p);
    const side = Math.max(18, Math.round((this.width - 900) / 2) + 16);
    const max = Math.max(120, Math.floor((this.width - 2 * side) * 0.85));
    const longest = Math.max(0, ...p.text.split("\n").map((l) => l.length));
    const w = Math.min(max, Math.max(200, Math.ceil(longest * 8.8) + 32));
    const act = (id, label, fn) => div().id(id).px(8).py(2).rounded(6).cursor_pointer().text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    return v_flex().w_full().items_end().gap(4).child(
      v_flex().w(w).flex_none().gap(6).px(14).py(10).rounded(14).bg(t.raised).border_1().border_color(t.border).opacity(0.75)
        .when(p.files > 0, (el) => el.child(div().text_size(12).text_color(t.dim).child(`${p.files} file${p.files > 1 ? "s" : ""} attached`)))
        .when(Boolean(p.text), (el) => el.child(this.markdown(`pending-${i}`, emojify(p.text)))))
      .child(h_flex().gap(4).items_center().text_size(11.5).text_color(t.dim)
        // Codex doesn't queue: a message sent while it works goes straight into
        // the running turn as guidance, so there's nothing to send now or edit.
        .child(div().pr(4).child(waiting && claude ? "Steering · read at its next step"
          : !claude && (status === "working" || status === "blocked") ? "Steering · added to the running turn" : "Sending…"))
        .when(waiting && claude, (el) => el
          .child(act(`send-now-${i}`, "Send now", () => this.sendNow()))
          .when(Boolean(p.text), (el) => el.child(act(`edit-q-${i}`, "Edit", () => this.editQueued())))));
  }

  shown() {
    let ents = this.t?.entries ?? [];
    // Searching: only what matches, the newest 200.
    const q = this.searching ? this.search.value().trim().toLowerCase() : "";
    if (q) {
      const text = (e) => [e.text, e.title, ...(e.items ?? []).flatMap((i) => [i.name, i.summary, i.result])].filter(Boolean).join("\n").toLowerCase();
      ents = ents.filter((e) => text(e).includes(q));
      this.matches = ents.length;
      return { start: Math.max(0, ents.length - 200), ents };
    }
    return { start: Math.max(0, ents.length - this.limit), ents };
  }

  openSearch(cx) {
    this.searching = true;
    this.search.focus();
    cx.notify();
  }

  closeSearch(cx) {
    this.searching = false;
    this.search.set_value("");
    this.off = 0;
    this.input.focus();
    cx.notify();
  }

  // Images are drawn from Herdr's folder, so the shown ones are copied there first.
  cacheShown(cx) {
    const { start, ents } = this.shown();
    for (const e of ents.slice(start)) {
      for (const img of [...(e.images ?? []), ...(e.items ?? []).flatMap((i) => i.images)]) this.cache(img, cx);
    }
  }

  cache(img, cx) {
    img.ref ??= img.data ? hash(img.data.slice(0, 8192) + img.data.length) : hash(img.path);
    if (this.images[img.ref]) return;
    this.images[img.ref] = "pending";
    cx.spawn(async (cx) => {
      try {
        const ext = img.ext ?? (img.path.split(".").pop() || "png").toLowerCase();
        const rel = `${CACHE}/${img.ref}.${ext}`, abs = `${appHome()}/${rel}`;
        if (img.data) await fs.writeFile(abs, Buffer.from(img.data, "base64"));
        else if ((await exec("cp", [img.path, abs])).code !== 0) throw new Error("copy failed");
        const { w, h } = (await imageSize(abs)) ?? { w: 320, h: 240 };
        this.images[img.ref] = { rel, abs, w, h };
      } catch {
        this.images[img.ref] = "failed";
      }
      cx.notify();
    });
  }

  send(cx) {
    const menu = this.slash();
    if (menu) return this.choose(menu.pickable[menu.sel], cx);
    const mm = this.mentionMenu();
    if (mm?.items.length) return this.pickMention(mm.items[mm.sel], cx);
    const em = this.emojiMenu();
    if (em) return this.pickEmoji(em.items[em.sel], cx);
    if (this.panelLive()) { this.input.set_value(""); this.panelKeys("enter"); return cx.notify(); }
    const text = emojify(this.input.value().trim());
    const cmd = this.dialog ? null : this.typedCommand();
    if (cmd) this.used(cmd.name);
    if (cmd?.action && this.hostCommand(cmd, text.replace(/^\/\S+\s*/, ""), cx)) return cx.notify();
    const files = this.attach.map((a) => a.path);
    if (this.dialog) return this.startChat(text, files, cx);
    // glass: hc send won't type into a program that's asking something: keep the text.
    // glass: the question's "Type your own answer" is chosen: the text answers it.
    if (this.typing && text && (this.idleAsk || this.terminal()?.status === "blocked")) {
      this.input.set_value("");
      this.typing = false;
      this.screen = this.idleAsk = null;
      hc(["send", "--force", this.term, "--", text]).then((r) => { if (r.code !== 0) { this.input.set_value(text); this.error = "Couldn't send the answer"; } });
      return cx.notify();
    }
    if (this.idleAsk || (!this.dialog && this.terminal()?.status === "blocked")) { this.error = ASK_FIRST; return cx.notify(); }
    // A lone "/" would open the terminal's own menu and run its first command.
    if (!this.term || ((!text || text === "/") && !files.length)) { if (!files.length) this.input.set_value(""); return; }
    this.input.set_value("");
    this.attach = [];
    this.off = 0;
    // Slash commands and ! lines are logged as notes, not messages: no bubble for them.
    if (!/^[\/!]/.test(text)) this.pending.push({ text, files: files.length, users: this.userCount(), at: Date.now() });
    cx.spawn(async (cx) => this.deliver(text, files, cx));
    // A command that opens a picker or panel there: show it here, live.
    if (cmd?.picker || /^\/\S+/.test(text)) this.openPanel(text, cx, !cmd?.picker);
    cx.notify();
  }

  async deliver(text, files, cx) {
    const paths = [];
    for (const f of files) {
      // An agent on another machine needs the file there.
      if (machineOf(this.term)) {
        const r = await hc(["put", this.term, f]);
        paths.push(r.code === 0 ? r.stdout.trim() : f);
      } else paths.push(f);
    }
    const message = [...paths.map(shellEscape), text].filter(Boolean).join(" ");
    if (!message) return;
    const r = await hc(["send", this.term, "--", message]);
    this.error = r.code === 0 ? null : r.stderr.trim() || "send failed";
    // glass: not sent: no "sending" bubble, and the text back in the box (unless something
    // new was typed meanwhile), so it isn't lost.
    if (r.code !== 0) {
      const i = this.pending.findIndex((p) => p.text === text);
      if (i >= 0) this.pending.splice(i, 1);
      if (!this.input.value().trim()) this.input.set_value(text);
    }
    cx.notify();
  }

  // Starts the picked agent in a new space, with a chat pane over its terminal.
  startChat(text, files, cx) {
    const { kind, machine } = this.cfg;
    const cat = this.loadCatalog(kind, machine, cx);
    const model = this.cfg.model ?? cat.model, effort = this.cfg.effort ?? cat.effort;
    const folder = this.cfg.folder || this.defaultFolder(machine);
    if (this.starting) return;
    if (machine && files.length) { this.error = "Attach files once the chat has started"; return cx.notify(); }
    this.starting = true;
    this.error = null;
    cx.spawn(async (cx) => {
      try {
        const task = [...files.map(shellEscape), text].filter(Boolean).join(" ");
        const recent = (shared("chat.recent") ?? []).filter((x) => !(x.folder === folder && x.machine === machine));
        setShared("chat.recent", [{ folder, machine }, ...recent].slice(0, 6));
        setShared("chat.kind", kind);
        // glass: sessions are grouped by folder, not by space: on the shown space's machine a
        // new chat is a tab in that space; elsewhere it needs a space on that machine.
        const here = activeSpace();
        const inTab = here && (here.machine ?? null) === (machine ?? null);
        const spec = inTab
          ? { space: here.id, folder, argv: launchArgv(kind, model, effort), ...(task ? { task } : {}) }
          : { folder, machine: machine ?? "", argv: launchArgv(kind, model, effort), ...(task ? { task } : {}) };
        const chatProps = { terminal: "__TERM__", started: true, model, effort };
        const r = await exec("sh", ["-c", NEW_SPACE, "sh", JSON.stringify(spec), JSON.stringify(chatProps), inTab ? "tab.new" : "space.new"]);
        if (r.code !== 0) throw new Error(r.stderr.trim() || "Couldn't start the chat");
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.starting = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  // The shown space's folder when it's on that machine, else the home folder there.
  defaultFolder(machine) {
    const s = activeSpace();
    return s && (s.machine ?? null) === machine && s.folder ? s.folder : machine ? "" : home();
  }

  // Opens a chat beside an agent that's already running.
  openBeside(address, cx) {
    cx.spawn(async (cx) => {
      try {
        const pane = panes().find((p) => p.terminal === address)?.pane;
        if (!pane) throw new Error("That agent has no pane to open beside");
        run("pane.focus", { pane });
        await herdr("pane.split", { direction: "right", pane, mod: "chat", props: { terminal: address } });
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  // Switches the running session's model or effort.
  applyModel(model, effort, cx) {
    const kind = this.t?.kind ?? agentKind(this.terminal());
    if (!kind || this.switching) return;
    // glass: Claude's /model sent mid-turn waits in its queue and runs after its settings file
    // is put back, saving the model as the default after all: only switch between turns.
    if (kind === "claude" && ["working", "blocked"].includes(this.terminal()?.status)) {
      this.error = "Change the model once Claude has finished this turn.";
      return cx.notify();
    }
    const cur = this.current();
    this.switching = true;
    cx.spawn(async (cx) => {
      try {
        // Claude resets effort to the new model's default; send it too.
        const m = model && model !== cur.model ? model : kind === "codex" ? cur.model : null;
        const e = effort ?? cur.effort;
        await switchModel(this.term, kind, m, e, machineOf(this.term), (ms) => sleep(cx, ms));
        this.chosen = { model: model ?? cur.model, effort: e ?? cur.effort, logged: this.t?.model };
      } catch (err) {
        this.error = String(err?.message ?? err);
      }
      this.switching = false;
      cx.notify();
    });
    cx.notify();
  }

  // The running session's model and effort: what was picked here, else what the log says.
  current() {
    const kind = this.t?.kind ?? agentKind(this.terminal());
    const cat = kind ? this.loadCatalogCached(kind, machineOf(this.term)) : null;
    // A model change in the terminal itself shows up in the log and wins.
    if (this.chosen?.logged !== undefined && this.t?.model && this.chosen.logged !== this.t.model
      && !this.t.model.startsWith(this.chosen.model)) this.chosen = null;
    const logged = this.t?.model ? cat?.models.find((m) => this.t.model.startsWith(m.id))?.id ?? this.t.model : null;
    return {
      kind, cat,
      model: this.chosen?.model ?? logged ?? cat?.model,
      effort: this.chosen?.effort ?? this.t?.effort ?? cat?.effort,
      // A pick here holds until the log reports a mode of its own.
      mode: (this.mode && this.mode.logged === this.t?.mode ? this.mode.id : null) ?? this.t?.mode ?? (kind === "claude" ? "default" : null),
    };
  }

  loadCatalogCached(kind, machine) {
    return this.catalogs[`${kind}@${machine ?? ""}`] ?? null;
  }

  // Shows the agent's terminal to the right of the chat, or hides it again.
  toggleTerminal(cx) {
    const mine = this.myPane();
    if (mine && !this.termHidden(mine)) return this.hideTerminal(mine, cx);
    this.showTerminal(cx);
  }

  // Hiding moves only the agent's terminal away (see backstage.js): other
  // terminals split beside the chat stay.
  hideTerminal(mine, cx) {
    if (this.moving) return;
    this.moving = true;
    cx.spawn(async (cx) => {
      try { await hide(this.terminal(), mine.tab); } catch (e) { this.error = `Couldn't hide the terminal: ${e?.message ?? e}`; }
      this.moving = false;
      cx.notify();
    });
  }

  showTerminal(cx) {
    const mine = this.myPane();
    if (!mine) {
      if (this.terminal()?.state === "live") run("terminal.peek", { terminal: this.term });
      return;
    }
    if (!this.termHidden(mine)) {
      const tp = panes().find((p) => p.terminal === this.term);
      return tp && run("pane.focus", { pane: tp.pane });
    }
    if (this.moving) return;
    this.moving = true;
    // One after another through the CLI: a swap sent before the zoom lands
    // does nothing. The swap is a no-op when the terminal is already right.
    cx.spawn(async (cx) => {
      try {
        if (mine.zoomed) await herdr("pane.zoom", { pane: mine.pane });
        if (away(this.terminal())) await show(this.terminal());
        let tp = null;
        for (let i = 0; i < 30 && !tp; i++) {
          tp = panes().find((p) => p.terminal === this.term && p.tab === mine.tab);
          if (!tp) await exec("sh", ["-c", "sleep 0.1"]);
        }
        if (tp) {
          await herdr("pane.focus", { pane: tp.pane });
          await herdr("pane.swap", { direction: "right" }).catch(() => {});
        }
      } catch (e) { this.error = `Couldn't show the terminal: ${e?.message ?? e}`; }
      this.moving = false;
      cx.notify();
    });
  }

  // Dropped files are copied first: a screenshot dragged from its corner
  // thumbnail is a temporary file macOS deletes moments later.
  addFiles(paths, cx) {
    this.input.focus();
    cx.spawn(async (cx) => {
      for (const src of paths) {
        const name = src.split("/").pop();
        const path = `${appHome()}/${CACHE}/files/${Date.now()}-${name}`;
        await fs.mkdir(`${appHome()}/${CACHE}/files`, { recursive: true }).catch(() => {});
        if ((await exec("cp", ["-R", src, path])).code !== 0) { this.error = `Couldn't attach ${name}`; continue; }
        const a = { path, name, image: IMAGE_EXT.test(name) ? { path } : null };
        if (a.image) this.cache(a.image, cx);
        this.attach.push(a);
      }
      cx.notify();
    });
  }

  // A pasted screenshot: save the clipboard image and attach it.
  pasteImage(cx) {
    cx.spawn(async (cx) => {
      const path = `${appHome()}/${CACHE}/paste-${Date.now()}.png`;
      const got = await pasteImage(path);
      if (got === "missing") notify({ title: "Can't paste images here", body: "Install wl-clipboard (or xclip), or drop the image on the chat", level: "warning", timeout: 5000 });
      else if (got) this.addFiles([path], cx);
    });
  }

  clamp() {
    this.off = Math.max(0, Math.min(this.off, Math.max(0, this.contentH - this.viewH)));
  }

  // ---- drawing ----

  chip(id, label, selected, action, t) {
    return div().id(id).px(10).py(5).rounded(8).cursor_pointer().text_size(12).border_1()
      .border_color(selected ? t.accent : t.border).bg(selected ? t.selected : t.surface)
      .text_color(selected ? t.foreground : t.muted).hover((s) => s.bg(t.hover)).on_click(action).child(label);
  }

  button(id, text, action, t, primary) {
    return div().id(id).flex_none().px(10).py(5).rounded(8).cursor_pointer().text_size(12)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_click(action).child(text);
  }

  img(ref, t, maxW = 360, maxH = 260) {
    const c = this.images[ref];
    if (!c || typeof c === "string") {
      return div().w(120).h(80).rounded(8).bg(t.raised).flex().items_center().justify_center()
        .text_size(11).text_color(t.dim).child(c === "failed" ? "image" : "…");
    }
    const k = Math.min(1, maxW / c.w, maxH / c.h);
    return div().id(`img-${ref}`).cursor_pointer().rounded(8).overflow_hidden().border_1().border_color(t.border)
      .tooltip("Open").on_click(() => openFile(c.abs))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); fileMenu(c.abs, null); })
      .child(image(c.rel).w(Math.round(c.w * k)).h(Math.round(c.h * k)));
  }

  markdown(id, text) {
    // glass: Markdown file links open in Typora (see openLink).
    return TextView.markdown(id, text).selectable(true).on_link_click((url) => {
      const term = terminals().find((x) => x.address === this.term);
      // Another machine's files aren't here to open.
      if (machineOf(this.term)) openFile(url);
      else openLink(url, term?.foreground?.cwd ?? term?.cwd);
    });
  }

  entry(e, t, last) {
    if (e.kind === "user") {
      // A width of its own: with only a max width, the text inside shrinks to
      // one letter per line when the pane narrows. Sized from the longest line.
      const side = Math.max(18, Math.round((this.width - 900) / 2) + 16);
      const max = Math.max(120, Math.floor((this.width - 2 * side) * 0.85));
      const longest = Math.max(0, ...(e.text ?? "").split("\n").map((l) => l.length));
      const w = e.images.length ? max : Math.min(max, Math.ceil(longest * 8.8) + 32);
      // On hover, Copy and Edit (back into the message box to change and send
      // again) under the bubble, in a row that's always there.
      const on = this.hovered === e.key && Boolean(e.text);
      return v_flex().id(`row-${e.key}`).w_full().items_end().gap(4).on_hover(this.hover(e.key))
        .child(v_flex().w(w).flex_none().gap(8).px(14).py(10).rounded(14).bg(t.raised)
          .when(e.images.length > 0, (el) => el.child(h_flex().flex_wrap().gap(6).children(e.images.map((i) => this.img(i.ref, t, 280, 200)))))
          .when(Boolean(e.text), (el) => el.child(this.markdown(e.key, emojify(e.text)))))
        .child(h_flex().h(24).gap(4).when(on, (el) => el
          .child(this.tinyButton(`copyu-${e.key}`, this.copied === `u-${e.key}` ? "check" : "copy", "Copy", (_e, cx) => this.copyOut(e.text, `u-${e.key}`, cx), t))
          .child(this.tinyButton(`edit-${e.key}`, "edit", "Edit and send again", (_e, cx) => { this.input.set_value(""); this.input.replace(e.text); this.input.focus(); cx.notify(); }, t))));
    }
    if (e.kind === "assistant") {
      return div().id(`row-${e.key}`).w_full().child(this.reply(e, t));
    }
    if (e.kind === "md") return div().w_full().px(16).py(12).rounded(12).border_1().border_color(t.border).bg(t.surface)
      .text_size(12.5).child(this.markdown(`md-${e.key}`, e.text));
    // What a slash command printed, as the terminal shows it.
    if (e.kind === "output") {
      const lines = e.text.split("\n");
      const shown = lines.length > 40 ? [...lines.slice(0, 40), `… ${lines.length - 40} more lines`] : lines;
      const id = `out-${e.key}`, open = this.open.has(id);
      return v_flex().w_full().gap(6)
        .child(h_flex().gap(6).items_center().text_size(13).text_color(t.dim)
          .child(div().child(`Output · ${lines.length} line${lines.length === 1 ? "" : "s"}`))
          .child(this.toggle(id, open, t)))
        .when(open, (el) => el.child(div().w_full().rounded(10).bg(t.surface).text_size(12).text_color(t.muted)
          .child(this.markdown(id, fenced(shown.join("\n"))))));
    }
    if (e.kind === "note") {
      const text = e.text.length > 400 ? e.text.slice(0, 400) + "…" : e.text;
      const note = h_flex().w_full().justify_center().child(
        h_flex().gap(8).px(10).py(3).rounded(8).bg(t.surface).text_size(11.5).text_color(t.dim).child(text)
          .when(Boolean(e.summary), (el) => el.child(div().id(`sum-${e.key}`).cursor_pointer().text_color(t.accent)
            .hover((s) => s.underline())
            .on_click((_e, cx) => { this.summaryOpen = this.summaryOpen === e.key ? null : e.key; cx.notify(); })
            .child(this.summaryOpen === e.key ? "Hide summary" : "Show summary"))));
      if (!e.summary || this.summaryOpen !== e.key) return note;
      return v_flex().w_full().gap(8).child(note).child(div().w_full().px(16).py(12).rounded(12).border_1()
        .border_color(t.border).bg(t.surface).text_size(13).child(this.markdown(`summary-${e.key}`, e.summary)));
    }
    return this.tools(e, t, last);
  }

  tools(e, t, last) {
    const open = this.open.has(e.key);
    const label = toolsLine(e.items);
    const running = last && e.items.some((i) => i.result === null) && this.terminal()?.status === "working";
    const failed = e.items.some((i) => i.error);
    const thumbs = e.items.flatMap((i) => i.images);
    return v_flex().w_full().gap(6)
      .child(h_flex().id(`tg-${e.key}`).gap(6).items_center().cursor_pointer().text_size(13).text_color(t.dim)
        .hover((s) => s.text_color(t.muted))
        .on_click((_ev, cx) => { open ? this.open.delete(e.key) : this.open.add(e.key); cx.notify(); })
        .child(div().w(10).flex_none().child(open ? "▾" : "▸"))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(running, (el) => el.child(div().flex_none().text_color(t.working).frames(SPINNER, 90)))
        .when(failed, (el) => el.child(div().flex_none().text_color(t.blocked).child("error"))))
      .when(!open && thumbs.length > 0, (el) => el.child(h_flex().pl(16).gap(6).children(thumbs.map((i) => this.img(i.ref, t, 160, 110)))))
      .when(open, (el) => el.children(e.items.map((i, n) => this.tool(e.key, n, i, t))));
  }

  // A small "Show output" / "Hide output" button. It takes the mouse press itself, so the
  // selectable text around it can't swallow the click.
  toggle(id, open, t, label = "output") {
    return div().id(`tgl-${id}`).flex_none().px(8).py(2).rounded(6).cursor_pointer().text_size(12)
      .bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); open ? this.open.delete(id) : this.open.add(id); cx.notify(); })
      .child(`${open ? "Hide" : "Show"} ${label}`);
  }

  // One call: a single line (the tool and what it worked on). Clicked, its command and output.
  tool(key, n, i, t) {
    const id = `${key}-${n}`;
    const open = this.open.has(id);
    const hasResult = i.result !== null && i.result.trim() !== "";
    const command = i.command || i.summary;
    const detail = Boolean(command) || hasResult;
    const result = (i.result ?? "").split("\n");
    const clipped = result.length > 30 ? [...result.slice(0, 30), `… ${result.length - 30} more lines`] : result;
    const file = toolFile(i, this.frameFolder());
    return v_flex().pl(16).gap(4)
      .child(h_flex().id(`tc-${id}`).gap(8).items_center().text_size(13).rounded(6)
        .when(Boolean(file), (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); fileMenu(file, machineOf(this.term)); }))
        .when(detail, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { open ? this.open.delete(id) : this.open.add(id); cx.notify(); }))
        .child(div().w(10).flex_none().text_color(t.dim).child(detail ? (open ? "▾" : "▸") : ""))
        .child(div().flex_none().font_semibold().text_color(t.muted).child(toolName(i.name)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(toolTarget(i)))
        .when(i.error, (el) => el.child(div().flex_none().pr(4).text_size(12).text_color(t.blocked).child("error"))))
      .when(i.images.length > 0, (el) => el.child(h_flex().pl(18).flex_wrap().gap(6).children(i.images.map((im) => this.img(im.ref, t, 280, 200)))))
      .when(open && Boolean(command), (el) => el.child(div().pl(18).text_size(12)
        .child(this.markdown(`${id}-cmd`, fenced(command)))))
      .when(open && hasResult, (el) => el.child(div().ml(18).rounded(6).border_1().border_color(i.error ? t.blocked : t.border).text_size(12)
        .child(this.markdown(`${key}-r${n}`, fenced(clipped.join("\n"))))));
  }

  // Model and effort picks, for a new chat or the running one.
  modelChips(prefix, cat, model, effort, pick, t) {
    const efforts = cat?.models.find((m) => m.id === model)?.efforts ?? [];
    const label = (text) => div().w(52).flex_none().pt(5).text_size(12).text_color(t.dim).child(text);
    return v_flex().gap(8)
      .child(h_flex().gap(8).items_start().child(label("Model"))
        .child(h_flex().flex_1().gap(6).flex_wrap()
          .when(Boolean(cat?.loading), (el) => el.child(div().text_size(12).text_color(t.dim).child("…")))
          .children((cat?.models ?? []).map((m) => this.chip(`${prefix}-m-${m.id}`, m.name, m.id === model, (_e, cx) => pick(m.id, null, cx), t)))))
      .when(efforts.length > 0, (el) => el.child(h_flex().gap(8).items_start().child(label("Effort"))
        .child(h_flex().flex_1().gap(6).flex_wrap()
          .children(efforts.map((e) => this.chip(`${prefix}-e-${e}`, e, e === effort, (_ev, cx) => pick(null, e, cx), t))))));
  }

  newChat(t) {
    const { kind, machine } = this.cfg;
    const cat = this.loadCatalogCached(kind, machine);
    const model = this.cfg.model ?? cat?.model, effort = this.cfg.effort ?? cat?.effort;
    const folder = this.cfg.folder || this.defaultFolder(machine) || "~";
    const others = machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
    const recent = (shared("chat.recent") ?? []).filter((r) => r.machine === machine && r.folder && r.folder !== folder);
    const running = terminals().filter((x) => agentKind(x) && x.state === "live");
    const label = (text) => div().pt(6).text_size(12).font_semibold().text_color(t.muted).child(text);
    const form = v_flex().w_full().max_w(640).gap(10)
      .child(div().text_size(18).font_semibold().child(this.starting ? "Starting…" : "New chat"))
      .child(label("Agent"))
      .child(h_flex().gap(6).children(Object.entries(AGENTS).map(([k, name]) => this.chip(`agent-${k}`, name, k === kind, (_e, cx) => {
        this.cfg = { ...this.cfg, kind: k, model: null, effort: null };
        this.loadCatalog(k, machine, cx);
        cx.notify();
      }, t))))
      .when(others.length > 0, (el) => el.child(label("Machine")).child(h_flex().gap(6).flex_wrap()
        .children([null, ...others].map((m) => this.chip(`machine-${m ?? "here"}`, m ?? "This computer", m === machine, (_e, cx) => {
          this.cfg = { ...this.cfg, machine: m, folder: null, model: null, effort: null };
          this.loadCatalog(this.cfg.kind, m, cx);
          cx.notify();
        }, t)))))
      .child(label("Folder"))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().px(10).py(6).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(12.5).child(tilde(folder)))
        .when(!machine, (el) => el.child(this.button("pick-folder", "Choose…", (_e, cx) => cx.spawn(async (cx) => {
          const f = await pickFolder({ prompt: "Where should the agent work?" });
          if (f) { this.cfg = { ...this.cfg, folder: f }; cx.notify(); }
        }), t))))
      .when(recent.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap().children(recent.map((r, n) =>
        this.chip(`recent-${n}`, tilde(r.folder) || "~", false, (_e, cx) => { this.cfg = { ...this.cfg, folder: r.folder }; cx.notify(); }, t)))))
      .child(label("Model and effort"))
      .child(this.modelChips("new", cat, model, effort, (m, e, cx) => {
        if (m) this.cfg = { ...this.cfg, model: m };
        if (e) this.cfg = { ...this.cfg, effort: e };
        cx.notify();
      }, t))
      .child(div().pt(4).text_size(12).text_color(t.dim).child("Type your first message below, or press Start to begin without one."))
      .when(running.length > 0, (el) => el.child(label("Or continue a running agent")).children(running.map((a) =>
        h_flex().id(`pick-${a.address}`).gap(8).px(10).py(7).rounded(8).cursor_pointer().bg(t.surface).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openBeside(a.address, cx))
          .child(div().flex_none().font_semibold().text_size(12.5).child(AGENTS[agentKind(a)]))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${a.title || a.address} · ${tilde(a.foreground?.cwd ?? a.cwd ?? "")}`)))));
    return div().id("new-scroll").flex_1().min_h(0).overflow_y_scrollbar()
      .child(h_flex().w_full().justify_center().px(24).py(24).child(form));
  }

  // The search bar, under the pane's header while searching.
  searchBar(t) {
    this.shown();
    return h_flex().id("search-bar").flex_none().key_context("ChatSearch")
      .on_action("chat_search_close", (_e, cx) => this.closeSearch(cx))
      .h(40).px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().child(Input.new(this.search).w_full().h(30).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(13.5)))
      .child(div().flex_none().text_size(12.5).text_color(t.dim).child(this.search.value().trim() ? `${this.matches ?? 0} match${this.matches === 1 ? "" : "es"}` : ""))
      .child(div().id("search-close").flex_none().px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.closeSearch(cx)).child("×"));
  }

  // glass: what every row of one redraw would otherwise look up again (each lookup copies
  // the whole pane or terminal list): read once per frame.
  frameFolder() {
    const f = this.frame ??= {};
    if (!("folder" in f)) { const term = this.terminal(); f.folder = term?.foreground?.cwd ?? term?.cwd ?? null; }
    return f.folder;
  }

  frameShell() {
    const f = this.frame ??= {};
    if (!("shell" in f)) f.shell = this.shellPane();
    return f.shell;
  }

  measured(key, el) {
    return div().w_full().on_size_change((size) => { this.heights[key] = size.height; }).child(el);
  }

  // Scrolls to your previous (-1) or next (1) message, its top just under the pane's top.
  // The list is drawn up from the bottom: a row's top sits at the heights of the rows
  // after it (each 16 apart, 18 of padding) plus its own, counted from the bottom.
  jump(dir) {
    const rows = this.rows ?? [];
    const tops = [];
    let below = 18;
    for (let k = rows.length - 1; k >= 0; k--) {
      const h = this.heights[rows[k].key] ?? 0;
      if (rows[k].mine) tops.push(below + h);
      below += h + 16;
    }
    const viewTop = this.off + this.viewH;
    const to = (top) => { this.off = top + 12 - this.viewH; this.clamp(); };
    if (dir < 0) {
      const up = tops.filter((x) => x > viewTop + 2);
      if (up.length) return to(Math.min(...up));
      // Past the oldest loaded message: load earlier ones, and go on from there next time.
      if (this.earlierLeft) { this.earlier = true; this.limit += PAGE; }
      return;
    }
    const down = tops.filter((x) => x < viewTop - 20);
    if (down.length) return to(Math.max(...down));
    this.off = 0;
  }

  // How full the conversation's context is: a bar with a break where Claude compacts it.
  contextMeter(t) {
    const ctx = this.t?.context;
    const kind = this.current().kind;
    // Claude Code logs only what's used; its window is 1M unless /context said otherwise.
    const window = ctx?.window || (kind === "claude" ? 1_000_000 : null);
    if (!ctx?.used || !window) return null;
    const pct = Math.min(100, (100 * ctx.used) / window);
    const AT = 40; // auto-compact
    const W = 84, GAP = 2;
    const left = Math.round((W - GAP) * AT / 100), right = W - GAP - left;
    const part = (w, from, to) => div().w(w).h(6).flex_none().rounded(2).bg(t.raised).overflow_hidden()
      .child(div().h_full().bg(t.done).w(Math.round(w * Math.max(0, Math.min(1, (pct - from) / (to - from))))));
    const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M` : `${Math.round(n / 1e3)}k`);
    return h_flex().id("context").flex_none().h(30).px(8).gap(8).items_center().rounded_full()
      .tooltip(`Context: ${k(ctx.used)} of ${k(window)} tokens used. The break marks ${AT}%, where it auto-compacts`)
      .child(h_flex().gap(GAP).items_center().child(part(left, 0, AT)).child(part(right, AT, 100)))
      .child(div().text_size(12.5).text_color(t.dim).child(`${Math.round(pct)}%`));
  }

  // What the pane's header (herdr-glass-chat-pane) shows for this chat, and its search
  // button: shared values keyed by this chat's pane, set only when they change.
  syncHead() {
    const pane = this.pane ?? this.myPane()?.pane;
    if (!pane) return;
    const head = { agent: AGENTS[this.current().kind] ?? "Chat", title: this.t?.title ?? null, term: this.term, searching: Boolean(this.searching) };
    const json = JSON.stringify(head);
    if (json !== this.headSent) { this.headSent = json; setShared(`chat.head:${pane}`, head); }
    // A click on the header's ↑ or ↓ since this chat opened.
    const nav = shared(`chat.nav:${pane}`);
    if (nav?.at > this.born && nav.at !== this.navReq) { this.navReq = nav.at; this.jump(nav.dir); }
    // A click on the header's search button since this chat opened.
    const req = shared(`chat.search:${pane}`);
    if (typeof req === "number" && req > this.born && req !== this.searchReq) {
      this.searchReq = req;
      this.searching = !this.searching;
      if (this.searching) this.search.focus();
      else { this.search.set_value(""); this.off = 0; this.input.focus(); }
    }
  }

  // A model's description: Claude Code's own when it gave one, else a short one here.
  modelTip(m) {
    const own = (this.models ?? []).find((x) => x.id === m.alias || x.id === m.id || (x.resolved && x.resolved.startsWith(m.id)))?.desc;
    return own || m.desc || MODEL_TIPS[m.alias] || null;
  }

  // The model and effort of the running session: a button in the message bar
  // whose menu opens upward.
  modelMenu(term, t) {
    const { cat, model, effort } = this.current();
    const name = [modelName(cat?.models, model), effort].filter(Boolean).join(" · ");
    if (!name) return div();
    const label = h_flex().gap(5).items_center()
      .child(div().text_color(t.foreground).child(this.switching ? "Switching…" : modelName(cat?.models, model)))
      .when(Boolean(effort) && !this.switching, (el) => el.child(div().text_color(t.dim).child(effort)))
      .child(svg("mods/chat/icons/chevron-down.svg").size(14).flex_none().text_color(t.muted));
    const efforts = cat?.models.find((m) => m.id === model)?.efforts ?? [];
    const pick = (m, e) => (_ev, cx) => { this.showModels = false; this.applyModel(m, e, cx); };
    const heading = (text) => div().px(10).pt(8).pb(4).text_size(11).font_semibold().text_color(t.dim).child(text);
    const item = (id, text, selected, action, tip) => h_flex().id(id).px(10).py(5).gap(8).rounded(6).cursor_pointer().text_size(12.5)
      .text_color(t.foreground).hover((s) => s.bg(t.hover)).on_click(action).when(Boolean(tip), (el) => el.tooltip(tip))
      .child(div().w(12).flex_none().text_color(t.accent).child(selected ? "✓" : ""))
      .child(div().flex_1().child(text));
    const menu = v_flex().w(240).p(4).rounded(10).border_1().border_color(t.border).bg(MENU_BG).shadow_lg()
      .child(heading("Model"))
      .children((cat?.models ?? []).map((m) => item(`mm-${m.id}`, m.name, m.id === model, pick(m.id, null), this.modelTip(m))))
      .when(efforts.length > 0, (el) => el.child(div().h(1).mx(6).my(4).bg(t.border)).child(heading("Effort"))
        .children(efforts.map((e) => item(`me-${e}`, e, e === effort, pick(null, e), EFFORT_TIPS[e]))))
      .when(term?.status === "working", (el) => el.child(div().px(10).py(6).text_size(11).text_color(t.dim).child("The agent is busy; a switch waits in its queue.")));
    return Popover.new("model-menu").anchor("bottom_right").open(Boolean(this.showModels))
      .on_open_change((open, cx) => { this.showModels = open; cx.notify(); })
      .trigger(div().id("model").flex_none().h(30).px(10).flex().items_center().rounded_full().cursor_pointer().text_size(13.5)
        .when(!this.showModels, (el) => el.tooltip("Model and effort: which Claude answers, and how long it thinks first"))
        .when(Boolean(this.showModels), (el) => el.bg(t.hover)).text_color(this.showModels ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).child(label))
      .content(menu);
  }

  body(t) {
    this.settle();
    const { start, ents } = this.shown();
    const shown = ents.slice(start);
    this.frame = {};
    this.rows = [...shown.map((e) => ({ key: e.key, mine: e.kind === "user" && !e.command })), ...this.pending.map((_p, i) => ({ key: `pending-${i}`, mine: false }))];
    this.earlierLeft = start > 0;
    // The conversation sits in a centered column as wide as the message card.
    const side = Math.max(18, Math.round((this.width - 900) / 2) + 16);
    const content = v_flex().id("content").absolute().left(0).right(0).bottom(-this.off).px(side).py(18).gap(16)
      .on_size_change((size, cx) => {
        // Scrolled up, what's on screen stays put whatever changes below it:
        // new messages, the live card, a streaming reply, a card or an image
        // loading. Only "Show earlier" adds above, and must not move it.
        if (this.off > 0 && this.contentH > 0 && !this.earlier) this.off += size.height - this.contentH;
        this.earlier = false;
        this.grew = false;
        this.contentH = size.height;
        this.clamp();
        cx.notify();
      })
      .when(start > 0, (el) => el.child(h_flex().w_full().justify_center().child(
        div().id("earlier").px(10).py(4).rounded(8).cursor_pointer().bg(t.surface).text_size(12).text_color(t.muted)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.earlier = true; this.limit += PAGE; this.cacheShown(cx); cx.notify(); })
          .child(`Show earlier (${start})`))))
      .when(start === 0 && Boolean(this.truncated), (el) => el.child(h_flex().w_full().justify_center()
        .child(div().text_size(11.5).text_color(t.dim).child("Older history is in the log but not loaded"))))
      .children(shown.map((e, n) => this.measured(e.key, this.entry(e, t, n === shown.length - 1))))
      .children(this.pending.map((p, i) => this.measured(`pending-${i}`, this.queued(p, i, t))))
;

    const scroll = div().id("scroll").relative().flex_1().min_h(0).overflow_hidden()
      .on_size_change((size, cx) => {
        // Rows rewrap at a new width: measure them all again.
        if (Math.abs(size.width - (this.width ?? 0)) > 1) this.heights = {};
        this.viewH = size.height; this.width = size.width; this.clamp(); cx.notify();
      })
      .on_scroll_wheel((e, cx) => { this.off += e.delta.y; this.clamp(); cx.notify(); })
      .child(content);

    // A thin scroll thumb, and a way back to the newest message.
    const max = this.contentH - this.viewH;
    if (max > 4 && this.viewH > 0) {
      const thumb = Math.max(24, this.viewH * this.viewH / this.contentH);
      const top = (1 - this.off / max) * (this.viewH - thumb);
      scroll.child(div().absolute().right(3).top(top).w(4).h(thumb).rounded(2).bg(t.border));
    }
    if (this.off > 40) {
      scroll.child(div().id("latest").absolute().bottom(12).right(16).px(10).py(5).rounded(12).cursor_pointer()
        .bg(t.popover).border_1().border_color(t.border).text_size(12).text_color(t.foreground)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.off = 0; cx.notify(); }).child("↓ Latest"));
    }
    if (!this.t) {
      const term = this.terminal(), name = AGENTS[agentKind(term)] ?? "The agent";
      const asking = Boolean(this.screen) && (term?.status === "blocked" || Boolean(parsePrompt(this.screen)));
      const msg = this.error
        ?? (!term ? "This chat's agent has ended." : asking ? `${name} needs an answer before it starts:`
          : term.status === "working" ? `${name} is working…`
          : this.missing ? `${name} is ready. Type your first message below.` : "Loading…");
      scroll.child(v_flex().absolute().inset_0().items_center().justify_center().gap(14).p(24)
        .child(div().text_color(t.dim).child(msg))
        .when(asking, (el) => el.child(div().w_full().max_w(720)
          .child(this.promptBox("The agent is asking:", t)))));
    }
    return scroll;
  }

  // A question on the agent's terminal: its text, and its choices as buttons
  // that move the selection there and confirm. Without a menu, the screen itself.
  promptBox(_title, t) {
    const form = this.idleAsk === "form";
    const q = form ? null : parsePrompt(this.screen);
    const key = (k, label) => this.button(`key-${k}`, label, () => hc(["keys", this.term, k]), t);
    const mono = settings().font_family;
    const lines = (this.screen ?? "").split("\n").filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
    // glass: a friendly card (the accent color, not the alarm red), the question's steps,
    // and each choice as its label over its description, wrapping inside the card.
    const who = { claude: "Claude", codex: "Codex" }[agentKind(this.terminal())] ?? "The agent";
    const items = q ? (q.items ?? q.options.map((label) => ({ label, desc: "" }))) : [];
    const pick = (n, cx) => { hc(["keys", this.term, ...choose(q.selected, n)]); this.screen = this.idleAsk = null; this.typing = false; cx.notify(); };
    const choice = (o, n) => {
      const on = n === q.selected;
      const rec = /\s*\(recommended\)\s*/i.test(o.label);
      const label = o.other ? "Type your own answer" : o.label.replace(/\s*\(recommended\)\s*/i, " ").trim();
      return h_flex().id(`choice-${n}`).w_full().min_w(0).px(14).py(10).gap(12).items_start().rounded(10).cursor_pointer().border_1()
        .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.surface)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (!o.other) return pick(n, cx);
          // Move to the free-text choice; what's typed in the message box goes there.
          hc(["keys", this.term, ...choose(q.selected, n).slice(0, -1)]);
          this.typing = true;
          cx.notify();
        })
        .child(div().flex_none().w(18).pt(1).text_size(12).text_color(t.dim).child(String(n + 1)))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().min_w(0).gap(8).items_center().flex_wrap()
            .child(div().min_w(0).text_size(13).font_medium().text_color(t.foreground).child(label + (o.current ? " ✓" : "")))
            .when(rec, (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("Recommended"))))
          .when(Boolean(o.desc), (el) => el.child(div().min_w(0).text_size(12).text_color(t.muted).child(o.desc)))
          .when(Boolean(o.other && this.typing), (el) => el.child(div().text_size(12).text_color(t.accent).child("Type it in the message box below and press Enter"))));
    };
    const steps = q?.steps ?? [];
    return v_flex().w_full().min_w(0).p(16).gap(12).rounded(14).border_1().border_color(t.accent).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().size(8).rounded(4).flex_none().bg(t.accent))
        .child(div().font_semibold().text_size(13).text_color(t.foreground).child(`${who} has a question`))
        .when(steps.length > 1, (el) => el.child(div().flex_1()).child(div().text_size(11.5).text_color(t.dim)
          .child(`${Math.min((q.step < 0 ? steps.length : q.step) + 1, steps.length)} of ${steps.length}`))))
      .when(steps.length > 1, (el) => el.child(h_flex().gap(6).flex_wrap().children(steps.map((x, i) =>
        div().px(10).py(4).rounded(8).text_size(12)
          .when(i === q.step, (d) => d.bg(t.selected).text_color(t.foreground).border_1().border_color(t.accent))
          .when(i !== q.step, (d) => d.text_color(x.done ? t.foreground : t.muted).border_1().border_color(t.border))
          .child(x.done ? `✓ ${x.label}` : x.label)))))
      .when(Boolean(q?.question), (el) => el.child(div().min_w(0).text_size(13).child(this.markdown("question", q.question))))
      .when(Boolean(q), (el) => el.child(v_flex().w_full().min_w(0).gap(8).children(items.map(choice))))
      .when(!q && lines.length > 0, (el) => el.child(div().min_w(0).text_size(11.5).text_color(t.muted)
        .when(Boolean(mono), (d) => d.font_family(mono))
        .child(this.markdown("screen", fenced(lines.slice(-24).join("\n"))))))
      .child(h_flex().gap(6).flex_wrap()
        .when(!q, (el) => el.child(key("up", "↑")).child(key("down", "↓"))
          .when(form, (el) => el.child(key("left", "←")).child(key("right", "→")))
          .child(key("enter", "Enter")))
        .when(steps.length > 1 && q.step > 0, (el) => el.child(key("left", "Back")))
        .child(this.button("key-esc", "Cancel", () => { hc(["keys", this.term, "esc"]); this.typing = false; }, t)));
  }

  // The message box: one card with the text on top and its controls under it.
  footer(term, t) {
    const status = term?.status;
    const working = status === "working";
    const typed = Boolean(this.input.value().trim()) || this.attach.length > 0;
    // A command chosen from the menu: what it takes, under the message box.
    const chosen = !this.dialog && !this.slash() && this.input.content().tokens.length > 0 ? this.typedCommand() : null;
    const stop = working && !typed && !this.dialog;
    const icon = (id, text, action, on, tip) => div().id(id).flex_none().size(30).rounded_full().flex().items_center().justify_center()
      .cursor_pointer().text_size(16).text_color(t.muted).when(Boolean(on), (el) => el.bg(t.hover)).when(Boolean(tip), (el) => el.tooltip(tip))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);
    const card = v_flex().w_full().max_w(900).rounded(18).border_1().border_color(this.inputFocused ? t.input : t.border)
      .bg(t.background).shadow_sm()
      .when(this.attach.length > 0, (el) => el.child(h_flex().px(12).pt(12).gap(8).flex_wrap().children(this.attach.map((a, n) =>
        div().relative()
          .child(a.image ? this.img(a.image.ref, t, 96, 72) : div().id(`att-${n}`).px(10).py(8).rounded(8).bg(t.raised).text_size(11.5)
            .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); fileMenu(a.path, null); }).child(a.name))
          .child(div().id(`rm-${n}`).absolute().top(-6).right(-6).size(18).rounded_full().flex().items_center().justify_center()
            .bg(t.foreground).text_color(t.background).text_size(11).cursor_pointer().hover((s) => s.opacity(0.8))
            .on_click((_e, cx) => { this.attach.splice(n, 1); cx.notify(); }).child("×"))))))
      .child(div().id("composer").w_full()
        .when(Boolean(this.slash()), (el) => el.key_context(this.slash().nav ? "ChatMenuNav" : "ChatMenu"))
        .when(!this.slash() && (Boolean(this.emojiMenu()) || Boolean(this.mentionMenu())), (el) => el.key_context("ChatMenu"))
        .when(!this.slash() && this.panelLive(), (el) => el.key_context("ChatPanel"))
        .on_action("chat_menu_up", (_e, cx) => this.menuKey({ keystroke: "up" }, cx))
        .on_action("chat_menu_down", (_e, cx) => this.menuKey({ keystroke: "down" }, cx))
        .on_action("chat_menu_left", (_e, cx) => this.menuKey({ keystroke: "left" }, cx))
        .on_action("chat_menu_escape", (_e, cx) => this.menuKey({ keystroke: "escape" }, cx))
        .on_action("chat_menu_right", (_e, cx) => this.menuKey({ keystroke: "right" }, cx))
        .on_key_down((e, cx) => this.menuKey(e, cx))
        .child(Textarea.new(this.input).w_full().px(16).pt(14).pb(6).border_0().bg(t.background).text_size(15).text_color(t.foreground)
          .token((tk) => div().px(6).rounded(6).bg(t.selected).text_color(t.accent).font_medium().child(tk.token.label ?? tk.token.text))))
      .when(Boolean(chosen), (el) => el.child(h_flex().px(16).pb(2).gap(8).text_size(11.5).text_color(t.dim)
        .when(Boolean(chosen?.hint), (r) => r.child(div().flex_none().child(chosen.hint)))
        .child(div().flex_1().min_w(0).truncate().child(chosen?.desc ?? ""))))
      .child(h_flex().px(8).pb(8).gap(4).items_center()
        .child(icon("attach", "+", (_e, cx) => this.pickFiles(cx), false, "Attach files or images (you can also drop them here or paste with ⌘V)"))
        .child(div().flex_1())
        .when(!this.dialog && Boolean(this.term), (el) => el.when(Boolean(this.contextMeter(t)), (el) => el.child(this.contextMeter(t))).child(this.modelMenu(term, t)))
        .child(div().id("send").flex_none().size(32).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_size(stop ? 12 : 16).font_semibold()
          .bg(stop ? t.accent : typed || this.dialog ? t.solid : t.raised)
          .text_color(stop ? t.accent_foreground : typed || this.dialog ? t.solid_foreground : t.dim)
          .hover((s) => s.opacity(0.85))
          .tooltip(stop ? "Stop the agent (it keeps what it has done so far)" : this.dialog ? "Start the agent" : "Send (Enter; Shift+Enter for a new line)")
          .on_click((_e, cx) => (stop ? hc(["interrupt", this.term]) : this.send(cx)))
          .child(stop ? div().size(12).rounded(3).bg(t.accent_foreground) : "↑")));
    return v_flex().flex_none().bg(t.background).px(16).pb(14).gap(8)
      .when(working, (el) => el.child(h_flex().w_full().justify_center().child(h_flex().w_full().max_w(900).px(6).gap(8).items_center().text_size(12).text_color(t.muted)
        .child(div().flex_none().text_color(t.working).frames(SPINNER, 90))
        .child(div().flex_1().min_w(0).truncate().child(term.report?.msg || "Working…")))))
      .when((status === "blocked" || Boolean(this.idleAsk)) && Boolean(this.t), (el) => el.child(h_flex().w_full().justify_center()
        .child(div().w_full().max_w(900).child(this.promptBox("The agent is asking:", t)))))
      .when(Boolean(this.error), (el) => el.child(h_flex().w_full().justify_center()
        .child(div().w_full().max_w(900).px(6).text_size(11.5).text_color(t.blocked).child(this.error))))
      .when(Boolean(this.panelView(t)), (el) => el.child(this.panelView(t)))
      .when(Boolean(this.slash()), (el) => el.child(h_flex().w_full().justify_center().child(this.commandMenu(t))))
      .when(!this.slash() && Boolean(this.emojiMenu()), (el) => el.child(h_flex().w_full().justify_center().child(this.emojiView(t))))
      .when(!this.slash() && Boolean(this.mentionMenu()), (el) => el.child(h_flex().w_full().justify_center().child(this.mentionView(t))))
      // glass: one-tap next steps for the latest reply (suggestNext): a tap sends it.
      .when(!this.dialog && !typed && !working && status !== "blocked" && !this.idleAsk && this.suggestions().length > 0, (el) => el.child(h_flex().w_full().justify_center()
        .child(h_flex().w_full().max_w(900).gap(6).flex_wrap().children(this.suggestions().map((x, i) => div().id(`suggest-${i}`)
          .px(10).py(5).rounded(14).border_1().border_color(t.border).bg(t.surface).text_size(12.5).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Send this")
          .on_click((_e, cx) => { this.suggest = null; this.input.set_value(x); this.send(cx); }).child(x))))))
      .child(h_flex().w_full().justify_center().child(card));
  }

  // The / menu over the message box: the commands that match what's typed,
  // a window of them around the highlighted one.
  commandMenu(t) {
    const { rows, pickable, sel, nav } = this.slash();
    const KICON = { app: "settings", harness: "terminal", skill: "scroll", plugin: "plugin", mcp: "plug" };
    const icon = (name, on) => svg(`mods/chat/icons/${name}.svg`).size(15).flex_none().text_color(on ? t.foreground : t.dim);
    const hover = (i) => (on, cx) => { if (on && this.menuSel !== i) { this.menuSel = i; cx.notify(); } };
    const shell = (id, i) => h_flex().id(id).px(10).py(6).gap(10).rounded(8).items_center().cursor_pointer()
      .bg(i === sel ? t.selected : MENU_BG).on_hover(hover(i)).on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    const draw = (r, i) => {
      if (r.type === "header") return div().px(10).pt(6).pb(3).text_size(11).font_semibold().text_color(t.dim).child(r.label);
      if (r.type === "sep") return div().h(1).mx(6).my(4).bg(t.border);
      if (r.type === "back") return h_flex().id("menu-back").px(8).py(5).gap(6).items_center().rounded(8).cursor_pointer().text_size(12).font_semibold().text_color(t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.menuSub = null; this.menuSel = 0; this.input.focus(); cx.notify(); })
        .child(svg("mods/chat/icons/back.svg").size(14).text_color(t.dim)).child(r.label);
      const on = i === sel;
      if (r.type === "sub" || r.type === "action") return shell(`menu-${r.id}`, i).on_click((_e, cx) => { this.choose(r, cx); this.input.focus(); })
        .child(icon(r.icon, on)).child(div().flex_1().text_size(13).child(r.label))
        .when(Boolean(r.detail), (el) => el.child(div().text_size(12).text_color(t.dim).child(r.detail)))
        .when(r.type === "sub", (el) => el.child(svg("mods/chat/icons/chevron.svg").size(13).text_color(t.dim)));
      if (r.type === "model") {
        const current = this.current().model;
        const here = r.m.id !== "default" && (r.m.id === current || r.m.resolved === current);
        return shell(`menu-m-${r.m.id}`, i).on_click((_e, cx) => this.choose(r, cx))
          .child(div().w(14).flex_none().text_color(t.accent).child(here ? "✓" : ""))
          .child(div().flex_none().text_size(13).child(r.m.name))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(r.m.desc ?? ""));
      }
      if (r.type === "session") return shell(`menu-s-${r.s.id}`, i).on_click((_e, cx) => this.choose(r, cx))
        .child(div().flex_1().min_w(0).truncate().text_size(13).child(r.s.title))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(r.s.when));
      if (r.type === "mode") {
        const now = this.current().mode;
        return shell(`menu-p-${r.mode.id}`, i).on_click((_e, cx) => this.choose(r, cx))
          .child(div().w(14).flex_none().text_color(t.accent).child(now === r.mode.id ? "✓" : ""))
          .child(div().flex_none().text_size(13).child(r.mode.label))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(r.mode.desc));
      }
      const c = r.c;
      return shell(`cmd-${i}`, i).on_click((_e, cx) => this.choose(r, cx))
        .child(icon(KICON[c.kind] ?? "terminal", on))
        .child(h_flex().flex_none().max_w(nav ? 250 : Math.min(320, Math.max(160, this.width * 0.32))).gap(6).items_baseline().overflow_hidden()
          .child(div().flex_none().text_size(13).font_medium().text_color(t.foreground).child(`/${c.label ?? c.name}`))
          .when(!nav && Boolean(c.hint), (el) => el.child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(c.hint))))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(on ? t.foreground : t.muted).child(c.desc))
        .when(!nav && c.aliases.length > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(c.aliases.map((a) => `/${a}`).join(" "))))
        .when(!nav && Boolean(c.picker) && !c.action, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("picker")));
    };
    // Long lists show a window around the highlighted row.
    const MAX = 9;
    const idx = new Map(pickable.map((r, i) => [r, i]));
    const head = rows.filter((r) => r.type === "back");
    const body = rows.filter((r) => r.type !== "back");
    let shown = body;
    if (pickable.length > MAX + 1 && body.every((r) => idx.has(r))) {
      const start = Math.max(0, Math.min(sel - Math.floor(MAX / 2), body.length - MAX));
      shown = body.slice(start, start + MAX);
    }
    const empty = this.menuSub === "resume" && !pickable.length
      ? div().px(10).py(8).text_size(12.5).text_color(t.muted).child(this.sessions ? "No earlier conversations in this folder." : "Looking for conversations…") : null;
    const card = v_flex().id("cmd-menu").p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(MENU_BG).shadow_md()
      .when(nav && !this.menuSub, (el) => el.w(420)).when(!nav || Boolean(this.menuSub), (el) => el.w_full())
      .children([...head, ...shown].map((r) => draw(r, idx.get(r) ?? -1)))
      .when(Boolean(empty), (el) => el.child(empty))
      .when(!nav || Boolean(this.menuSub), (el) => el.child(h_flex().px(10).pt(6).pb(2).gap(12).text_size(11).text_color(t.dim)
        .child(div().flex_1().child(pickable.length > MAX + 1 ? `${sel + 1} of ${pickable.length}` : ""))
        .child(nav ? "↑↓ choose · ← back · Enter pick · Esc close" : "↑↓ choose · Tab or Enter pick · Esc close")));
    return h_flex().w_full().max_w(900).child(card);
  }


  // The + button: the system's file picker.
  pickFiles(cx) {
    cx.spawn(async (cx) => {
      const paths = await pickFiles();
      if (paths === null) notify({ title: "No file picker", body: "Install zenity or kdialog, or drop files on the chat", level: "warning", timeout: 5000 });
      else if (paths.length) this.addFiles(paths, cx);
    });
  }

  render(cx) {
    const t = theme();
    const term = this.term ? this.terminal() : null;
    if (term) this.keepAway();
    // The 2-second check stopped too (see check): start it again.
    if (this.term && cx && Date.now() - (this.checked ?? 0) > 10000) {
      this.checked = Date.now();
      try { this.checkTimer?.cancel(); } catch {}
      this.checkTimer = cx.timer.every(2000, (cx) => this.check(cx));
    }
    if (!this.dialog && this.term) this.syncHead();
    if (!this.dialog && !this.term) {
      return v_flex().id("root").size_full().bg(t.background).items_center().justify_center().text_color(t.dim)
        .child(`No agent here. Press ${shortcut("N")} for a new chat.`);
    }
    return v_flex().id("root").size_full().bg(t.background).text_color(t.foreground).text_size(15)
      .key_context("ChatRoot")
      .on_action("chat_search", (_e, cx) => (this.searching ? this.closeSearch(cx) : this.openSearch(cx)))
      .on_action("chat_prev_msg", (_e, cx) => { this.jump(-1); cx.notify(); })
      .on_action("chat_next_msg", (_e, cx) => { this.jump(1); cx.notify(); })
      .on_drop((e, cx) => this.addFiles(e.paths, cx))
      .when(this.ended(term), (el) => el.child(v_flex().id("ended").flex_none().items_center().gap(8).py(10).border_b(1).border_color(t.border).bg(t.chrome)
        .child(div().text_color(t.muted).child("This agent's terminal has ended."))
        .child(div().id("close-chat").px(12).py(5).rounded(6).cursor_pointer().bg(t.solid).text_color(t.solid_foreground)
          .hover((s) => s.opacity(0.88)).on_click(() => this.closeChat()).child("Close chat"))))
      .when(!this.dialog, (el) => el.when(Boolean(this.searching), (el) => el.child(this.searchBar(t)))
        .child(v_flex().flex_1().min_h(0).min_w(0).child(this.body(t)).child(this.footer(term, t))))
      .when(this.dialog, (el) => el.child(this.newChat(t)).child(this.footer(term, t)));
  }
}
