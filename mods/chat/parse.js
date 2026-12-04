// Turns Claude Code and Codex session logs (JSONL) into chat entries:
// { kind: "user" | "assistant" | "tools" | "note", key, text, images, items }.
// Images come out as { data (base64) | path, ext } for the view to cache.

const MAX_RESULT = 6000;

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "");

// Anything content-like (string, [{text}], {output}) as plain text.
export function toText(x) {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return x.map(toText).filter(Boolean).join("\n");
  if (typeof x === "object") {
    if (typeof x.text === "string") return x.text;
    if (x.output != null) return toText(x.output);
    if (x.content != null) return toText(x.content);
  }
  return "";
}

const extOf = (media) => ({ "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" })[media] ?? "png";

function fromDataUrl(url) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url ?? "");
  return m ? { data: m[2], ext: extOf(m[1]) } : null;
}

// A one-line description of a tool call's input.
export function summarize(input) {
  let v = input;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return v.split("\n")[0]; } }
  if (v && typeof v === "object") {
    for (const k of ["description", "command", "cmd", "file_path", "path", "pattern", "url", "query", "prompt", "name"]) {
      const x = v[k];
      if (typeof x === "string" && x) return x.split("\n")[0];
      if (Array.isArray(x) && x.length) return x.join(" ").split("\n")[0];
    }
    if (v.action) return summarize(v.action);
    const first = Object.values(v).find((x) => typeof x === "string");
    if (first) return first.split("\n")[0];
  }
  return "";
}

// What a tool call runs or touches, whole: the command, else the file, pattern, URL or query.
export function commandOf(input) {
  let v = input;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return v.slice(0, 4000); } }
  if (v && typeof v === "object") {
    for (const k of ["command", "cmd", "file_path", "path", "pattern", "url", "query", "prompt"]) {
      const x = v[k];
      if (typeof x === "string" && x) return x.slice(0, 4000);
      if (Array.isArray(x) && x.length) return x.join(" ").slice(0, 4000);
    }
    if (v.action) return commandOf(v.action);
  }
  return "";
}

// glass: Codex's code mode runs its tools from a small JavaScript script (the `exec`
// tool): `text((await tools.exec_command({cmd:"ls"})).output)`. These pull out what the
// script runs, and the output under the "Script completed / Wall time / Output:" header.
function jsString(src, at) {
  return jsStringAt(src, at)?.value ?? null;
}

// The string literal at `at`: its value and the index just past its closing quote.
function jsStringAt(src, at) {
  const q = src[at];
  if (q !== '"' && q !== "'" && q !== "`") return null;
  let out = "";
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i];
    if (c === q) return { value: out, end: i + 1 };
    if (c !== "\\") { out += c; continue; }
    const n = src[++i];
    if (n === "n") out += "\n";
    else if (n === "t") out += "\t";
    else if (n === "r") out += "\r";
    else if (n === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 1, i + 5))) { out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16)); i += 4; }
    else if (n === "\n") continue;
    else out += n ?? "";
  }
  return null;
}

// The string literals of each `[...].map(` array in the script, with where each array ends:
// `["ls","pwd"].map(cmd => tools.exec_command({cmd}))` runs those commands.
function mappedArrays(src) {
  const out = [], open = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const lit = jsStringAt(src, i);
      if (!lit) break;
      open.at(-1)?.items.push(lit.value);
      i = lit.end - 1;
    } else if (c === "[") open.push({ items: [] });
    else if (c === "]") {
      const arr = open.pop();
      if (arr && /^\s*\.map\(/.test(src.slice(i + 1, i + 12))) out.push({ end: i, items: arr.items });
    }
  }
  return out;
}

// The string after `key:` in the object that starts at `at`, if the object has one.
function jsKey(src, at, key) {
  const re = new RegExp(`[{,\\s]${key}\\s*:\\s*`, "g");
  re.lastIndex = at;
  const m = re.exec(src);
  return m && m.index < at + 4000 ? jsString(src, m.index + m[0].length) : null;
}

export function unwrapExec(src) {
  const calls = [...src.matchAll(/\btools\.([A-Za-z0-9_]+)\(\s*/g)].map((m) => {
    const at = m.index + m[0].length;
    return { name: m[1], at, arg: jsString(src, at) };
  });
  if (!calls.length) return null;
  const arrays = mappedArrays(src);
  const cmds = calls.filter((c) => c.name === "exec_command").flatMap((c) => {
    const lit = jsKey(src, c.at, "cmd");
    if (lit) return [lit];
    // `{cmd}` or `{cmd: x}` from a mapped array: that array's commands.
    const arr = arrays.filter((a) => a.end < c.at).at(-1);
    return arr?.items ?? [];
  }).filter(Boolean);
  if (cmds.length) return { name: "exec_command", input: { command: cmds.join("\n\n") } };
  const c = calls[0];
  if (c.name === "apply_patch") {
    const files = [...(c.arg ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
    return { name: "apply_patch", input: { path: files.join(", ") || "patch" } };
  }
  if (c.name === "write_stdin") return { name: "wait", input: { description: "Waited for a running command" } };
  if (c.name === "web__run") {
    const q = jsKey(src, c.at, "q") ?? jsKey(src, c.at, "ref_id") ?? jsKey(src, c.at, "pattern");
    return { name: "web_search", input: { query: q ?? "the web" } };
  }
  if (c.name === "view_image") return { name: "view_image", input: { path: jsKey(src, c.at, "path") ?? "" } };
  return { name: c.name, input: { description: jsKey(src, c.at, "title") ?? jsKey(src, c.at, "description") ?? jsKey(src, c.at, "code") ?? c.name } };
}

export function execOutput(out) {
  const parts = (Array.isArray(out) ? out.map(toText) : [toText(out)]).filter((x) => x !== "");
  const head = /^Script (completed|running[^\n]*|[a-z]+)[^\n]*\n(?:Wall time[^\n]*\n)?(?:Output:\n)?\n?/.exec(parts[0] ?? "");
  if (!head) return { text: parts.join("\n"), error: false };
  parts[0] = parts[0].slice(head[0].length);
  let error = !/^(completed|running)/.test(head[1]);
  const result = (x) => (x && typeof x === "object" && typeof x.output === "string" ? x : null);
  const one = (x) => {
    const r = result(x);
    if (r) { if ((r.exit_code ?? 0) !== 0) error = true; return r.output; }
    if (x && typeof x === "object" && "status" in x && ("value" in x || "reason" in x)) {
      if (x.status === "rejected") { error = true; return String(x.reason?.message ?? x.reason ?? "failed"); }
      return one(x.value);
    }
    return typeof x === "string" ? x : JSON.stringify(x);
  };
  // Each text() the script called is a part of its own: an exec_command result as JSON,
  // a list of them (Promise.all / allSettled), or plain text.
  const texts = parts.map((p) => {
    // Codex cuts a long part short, with a note in front: the JSON then doesn't parse, so
    // the outputs are taken from it as far as they go.
    const note = /^Warning: truncated output[^\n]*\n(?:Total output lines: \d+\n)?\n?/.exec(p);
    const body = note ? p.slice(note[0].length) : p;
    let v;
    try { v = JSON.parse(body); } catch {
      // Several results, one JSON per line.
      const lines = body.split("\n").filter((l) => l.trim());
      const each = lines.map((l) => { try { return JSON.parse(l); } catch { return undefined; } });
      if (lines.length > 1 && each.every((x) => x !== undefined && (result(x) || (x && typeof x === "object" && "status" in x)))) {
        return each.map(one).filter((x) => x?.trim()).join("\n\n");
      }
      if (!/^\s*[\[{]/.test(body) || !body.includes('"output":"')) return p;
      const outs = [...body.matchAll(/"output":"((?:[^"\\]|\\.)*)("|$)/g)].map((m) => {
        try { return JSON.parse(`"${m[1].replace(/\\(u[0-9a-fA-F]{0,3})?$/, "")}"`); } catch { return m[1]; }
      });
      if (/"exit_code":[1-9]/.test(body)) error = true;
      return (note ? "(Output cut short by Codex)\n" : "") + outs.join("\n\n");
    }
    if (Array.isArray(v) && v.some((x) => result(x) || (x && typeof x === "object" && "status" in x))) return v.map(one).filter((x) => x?.trim()).join("\n\n");
    return result(v) || (v && typeof v === "object" && "status" in v && ("value" in v || "reason" in v)) ? one(v) : p;
  });
  let text = texts.filter((x) => x?.trim()).join("\n\n");
  if (head[1].startsWith("running") && !text.trim()) text = "Still running…";
  return { text, error };
}

export class Transcript {
  constructor(kind) {
    this.kind = kind;
    this.entries = [];
    this.tools = new Map();
    this.next = 0;
    this.title = null;
    // Messages waiting in Claude Code's own queue (sent while it worked), as its
    // queue operations record them: taken in order, absorbed mid-turn, or popped
    // back into its input.
    this.queue = [];
    // What the log says the session runs on (Claude doesn't log its effort).
    this.model = null;
    this.effort = null;
    // Tokens the session used, per model, from its replies (each counted once).
    this.tokens = {};
    this.counted = new Set();
    // Codex `exec` calls, whose output comes under a script header.
    this.execs = new Set();
  }

  push(entry) {
    entry.key = `e${this.next++}`;
    this.entries.push(entry);
    return entry;
  }

  last() { return this.entries[this.entries.length - 1]; }

  note(text) { if (text) this.push({ kind: "note", text }); }

  user(text, images = []) {
    text = (text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
      // glass: Claude Code wraps pasted text in tags of its own: the text without them.
      .replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
    // Slash commands and their output, as Claude Code records them.
    const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
      // /compact is logged again after the compaction: shown once, before it.
      const [before, note] = this.entries.slice(-2);
      if (note?.compact && before?.kind === "user" && before.text === `${cmd[1].trim()}${args ? " " + args : ""}`) return;
      return this.push({ kind: "user", command: true, text: `${cmd[1].trim()}${args ? " " + args : ""}`, images: [] });
    }
    const out = /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/.exec(text);
    if (out) {
      const o = stripAnsi(out[1]).trim();
      if (/^Compacted\b/.test(o) && this.entries.some((e) => e.compact)) return;
      if (o) this.push({ kind: "output", text: o });
      return;
    }
    if (/^<local-command-caveat>/.test(text)) return;
    const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
    if (bash) text = "! " + bash[1];
    const stdout = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(text);
    if (stdout) return this.note(stripAnsi(stdout[1]).trim().split("\n").slice(-6).join("\n"));
    if (/^\[Request interrupted/.test(text)) return this.note("Interrupted");
    // Other tag-wrapped injections (task notifications, environment context).
    if (/^<([a-z_-]+)[^>]*>[\s\S]*<\/\1>$/.test(text)) return;
    if (!text && !images.length) return;
    this.push({ kind: "user", text, images });
  }

  // /context's numbers, in place of the terminal's drawing of the same numbers.
  contextCard(md) {
    const tokens = /\*\*Tokens:\*\*\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)\s*\((\d+)%\)/i.exec(md);
    const win = { k: 1e3, m: 1e6 };
    const max = /([\d.]+)([km]?)$/.exec(tokens?.[2] ?? "");
    const size = (v) => { const m = /([\d.]+)([km]?)$/.exec(v ?? ""); return m ? parseFloat(m[1]) * (win[m[2]] ?? 1) : null; };
    if (max) this.context = { used: size(tokens[1]) ?? this.context?.used ?? 0, window: size(tokens[2]) };
    // Shown as the markdown itself (its table included), in place of the terminal's drawing.
    const card = { kind: "md", text: md.trim() };
    const prev = this.last();
    if (prev?.kind === "output") { Object.keys(prev).forEach((k) => k !== "key" && delete prev[k]); Object.assign(prev, card); }
    else this.push(card);
  }

  assistant(text) {
    if (!text?.trim()) return;
    const prev = this.last();
    if (prev?.kind === "assistant") prev.text += "\n\n" + text;
    else this.push({ kind: "assistant", text });
  }

  toolUse(id, name, input) {
    let group = this.last();
    if (group?.kind !== "tools") group = this.push({ kind: "tools", items: [] });
    const item = { id, name, summary: summarize(input), command: commandOf(input), result: null, error: false, images: [] };
    group.items.push(item);
    if (id) this.tools.set(id, item);
  }

  toolResult(id, content, error, plain) {
    const item = this.tools.get(id);
    if (!item) return;
    const parts = Array.isArray(content) ? content : [content];
    for (const p of parts) {
      if (p?.type === "image" && p.source?.data) item.images.push({ data: p.source.data, ext: extOf(p.source.media_type) });
      if (p?.type === "input_image") { const img = fromDataUrl(p.image_url); if (img) item.images.push(img); }
    }
    const text = stripAnsi(plain ?? toText(content));
    item.result = text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + "\n…" : text;
    item.error = Boolean(error);
  }

  feed(line) {
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (this.kind === "codex") this.codex(d);
    else this.claude(d);
  }

  claude(d) {
    if (d.isSidechain) return;
    // glass: newer compactions write the whole earlier conversation again after the boundary,
    // with its original timestamps: those records were shown already.
    if (this.compactAt && d.timestamp && d.timestamp < this.compactAt && d.type !== "queue-operation") return;
    if (d.type === "queue-operation") {
      const text = typeof d.content === "string" ? d.content : "";
      if (d.operation === "enqueue") this.queue.push(text);
      else if (d.operation === "dequeue") this.queue.shift();
      else if (d.operation === "remove") { const i = this.queue.indexOf(text); this.queue.splice(i >= 0 ? i : 0, 1); }
      else if (d.operation === "popAll") this.queue = [];
      return;
    }
    if (d.type === "ai-title" && d.aiTitle) this.title = d.aiTitle;
    // Each message logs the permission mode it was sent in.
    if (d.type === "user" && d.permissionMode) this.mode = d.permissionMode;
    if (d.type === "system" && d.subtype === "compact_boundary") {
      if (d.timestamp) this.compactAt = d.timestamp;
      // Until the next reply says exactly, the summary plus what every request carries.
      // Never more than before compacting.
      const after = d.compactMetadata?.postTokens, before = d.compactMetadata?.preTokens ?? Infinity;
      if (after != null) this.context = { used: Math.min(after + (this.base ?? 0), before), window: this.context?.window ?? null };
      return this.push({ kind: "note", text: "Conversation compacted", compact: true });
    }
    // Slash commands and what they print, in newer versions of Claude Code.
    if (d.type === "system" && d.subtype === "local_command" && typeof d.content === "string") return this.user(d.content);
    // A message sent while the agent worked and taken into that turn is logged
    // as an attachment, not a user message. Only the person's own.
    const q = d.attachment;
    if (q?.type === "queued_command" && (q.origin?.kind ?? "human") === "human" && (q.commandMode ?? "prompt") === "prompt") {
      if (typeof q.prompt === "string") return this.user(q.prompt);
      const blocks = Array.isArray(q.prompt) ? q.prompt : [];
      const images = blocks.filter((b) => b.type === "image" && b.source?.data).map((b) => ({ data: b.source.data, ext: extOf(b.source.media_type) }));
      return this.user(blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"), images);
    }
    if (d.type === "user") {
      // /context also logs its numbers as markdown: shown as such.
      const meta = d.message?.content;
      if (d.isMeta && typeof meta === "string" && meta.startsWith("## Context Usage")) return this.contextCard(meta);
      if (d.isCompactSummary && typeof meta === "string") {
        const note = [...this.entries].reverse().find((e) => e.compact);
        // Without the note to Claude at its end ("If you need specific details…").
        if (note) note.summary = meta.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
          .replace(/\n+If you need specific details from before compaction[\s\S]*$/, "").trim();
        return;
      }
      if (d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return;
      const c = d.message?.content;
      if (typeof c === "string") return this.user(c);
      if (!Array.isArray(c)) return;
      const texts = [], images = [];
      for (const b of c) {
        if (b.type === "text") texts.push(b.text);
        else if (b.type === "image" && b.source?.data) images.push({ data: b.source.data, ext: extOf(b.source.media_type) });
        else if (b.type === "tool_result") this.toolResult(b.tool_use_id, b.content, b.is_error);
      }
      if (texts.length || images.length) this.user(texts.join("\n"), images);
    } else if (d.type === "assistant") {
      if (d.message?.model && !d.message.model.startsWith("<")) this.model = d.message.model;
      const u = d.message?.usage, id = d.message?.id;
      // How full the context is: what the latest reply was sent and wrote.
      if (u && !d.message.model?.startsWith("<")) {
        if (this.base == null) this.base = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        this.context = { used: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0), window: this.context?.window ?? null };
      }
      if (u && id && !this.counted.has(id) && !d.message.model?.startsWith("<")) {
        this.counted.add(id);
        const m = (this.tokens[d.message.model] ??= { input: 0, output: 0 });
        m.input += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        m.output += u.output_tokens ?? 0;
      }
      for (const b of d.message?.content ?? []) {
        if (b.type === "text") this.assistant(b.text);
        else if (b.type === "tool_use") this.toolUse(b.id, b.name, b.input);
      }
    }
  }

  codex(d) {
    const p = d.payload ?? {};
    if (d.type === "compacted") return this.note("Conversation compacted");
    if (d.type === "turn_context") {
      this.model = p.model ?? this.model;
      this.effort = p.effort ?? p.collaboration_mode?.settings?.reasoning_effort ?? this.effort;
      // Which of /permissions' presets this turn ran with.
      const box = p.sandbox_policy?.type;
      if (box) this.mode = box === "read-only" ? "read" : box === "danger-full-access" ? "full" : p.approvals_reviewer === "auto_review" ? "auto" : "ask";
      return;
    }
    if (d.type === "event_msg" && p.type === "turn_aborted") return this.note("Interrupted");
    // Codex's running totals: tokens, how full the context is, and its limits.
    if (d.type === "event_msg" && p.type === "token_count") {
      const total = p.info?.total_token_usage;
      if (total) this.tokens = { [this.model ?? "codex"]: { input: total.input_tokens ?? 0, output: (total.output_tokens ?? 0) + (total.reasoning_output_tokens ?? 0) } };
      if (p.info) this.context = { used: p.info.last_token_usage?.total_tokens ?? 0, window: p.info.model_context_window ?? null };
      if (p.rate_limits) this.limits = p.rate_limits;
      return;
    }
    if (d.type !== "response_item") return;
    if (p.type === "message") {
      if (p.role === "assistant") return this.assistant(toText(p.content.filter((c) => c.type === "output_text")));
      if (p.role !== "user") return;
      const texts = [], images = [];
      for (const c of p.content ?? []) {
        if (c.type === "input_image") { const img = fromDataUrl(c.image_url); if (img) images.push(img); continue; }
        let t = (c.text ?? "").trim();
        if (!t || /^<\/?image\b/.test(t) || /^<([a-z_-]+)[^>]*>[\s\S]*<\/\1>$/.test(t) || /^# AGENTS\.md/.test(t)) continue;
        // The desktop app lists attachments, then "## My request:".
        const req = t.indexOf("## My request:");
        if (t.startsWith("# Files mentioned by the user:")) t = req >= 0 ? t.slice(req + 14).trim() : "";
        if (t) texts.push(t);
      }
      if (texts.length || images.length) this.user(texts.join("\n"), images);
    } else if (/_call$/.test(p.type)) {
      const id = p.call_id ?? p.id;
      // A message Codex sends while it keeps working is a reply, not a tool.
      if (p.name === "send_message_to_user_async") {
        let m = null; try { m = JSON.parse(p.arguments)?.message; } catch {}
        return this.assistant(m);
      }
      if (p.name === "exec" && typeof p.input === "string") {
        const inner = unwrapExec(p.input) ?? { name: "exec", input: { description: "Ran a script", command: p.input.trim() } };
        this.execs.add(id);
        return this.toolUse(id, inner.name, inner.input);
      }
      this.toolUse(id, p.name ?? p.type.replace(/_call$/, ""), p.arguments ?? p.input ?? p.action);
    } else if (/_call_output$/.test(p.type)) {
      if (!this.execs.has(p.call_id) && p.name !== "wait") {
        const o = toText(p.output);
        if (!/^Script (completed|running)/.test(o)) return this.toolResult(p.call_id, p.output, p.status === "failed");
      }
      const r = execOutput(p.output);
      this.toolResult(p.call_id, p.output, r.error || p.status === "failed", r.text);
    }
  }
}
