// Finds the session log an agent terminal is writing, and reads it as it grows.
import { exec } from "herdr";
import { Buffer } from "buffer";

// Start this far from the end of a long log; earlier history is skipped.
const TAIL_BYTES = 4 * 1024 * 1024;

const sh = (script, args, on) => exec("sh", ["-c", script, "sh", ...args], { on });

export const machineOf = (address) => (address?.includes("/") ? address.split("/")[0] : null);

export function agentKind(term) {
  const argv0 = term?.argv?.[0]?.split("/").pop() ?? "";
  const what = `${term?.report?.app ?? ""} ${term?.foreground?.name ?? ""} ${term?.program?.key ?? ""} ${argv0}`.toLowerCase();
  return what.includes("claude") ? "claude" : what.includes("codex") ? "codex" : null;
}

// Claude Code writes ~/.claude/sessions/<pid>.json with the live session id.
const CLAUDE = `
for p in "$1" $(pgrep -P "$1"); do
  f="$HOME/.claude/sessions/$p.json"
  [ -f "$f" ] || continue
  id=$(sed -n 's/.*"sessionId":"\\([^"]*\\)".*/\\1/p' "$f")
  [ -n "$id" ] || continue
  log=$(ls "$HOME"/.claude/projects/*/"$id".jsonl 2>/dev/null | head -1)
  [ -n "$log" ] && echo "$log" && exit 0
done`;

// Codex keeps its rollout file open; fall back to the newest one for this folder.
// glass: Codex also keeps its helpers' rollouts open (the approvals reviewer, sub-agents):
// their session_meta names a parent_thread_id. Those aren't the conversation, so skip them.
const CODEX = `
main() { while read -r f; do head -n 1 "$f" | grep -q '"parent_thread_id"' || { echo "$f"; return 0; }; done; return 1; }
kids=$(pgrep -P "$1" | tr '\\n' ' ')
grand=$(for k in $kids; do pgrep -P "$k"; done | tr '\\n' ' ')
for p in "$1" $kids $grand; do
  { lsof -p "$p" -Fn 2>/dev/null | sed -n 's/^n//p'; ls -l "/proc/$p/fd" 2>/dev/null | sed 's/.* -> //'; } | grep '/sessions/.*rollout-.*\\.jsonl$'
done | main && exit 0
find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -mtime -2 2>/dev/null | xargs ls -t 2>/dev/null | while read -r f; do
  head -c 20000 "$f" | grep -q "\\"cwd\\":\\"$2\\"" || continue
  head -n 1 "$f" | grep -q '"parent_thread_id"' && continue
  echo "$f"; break
done`;

export async function locate(term, kind) {
  const pid = term?.foreground?.pid;
  if (!pid) return null;
  const on = machineOf(term.address);
  const r = await sh(kind === "codex" ? CODEX : CLAUDE, [String(pid), term.foreground.cwd ?? ""], on);
  return r.stdout.trim().split("\n")[0] || null;
}

// Reads complete new lines from `file` since the last call.
export class Tail {
  constructor(file, on) {
    this.file = file;
    this.on = on;
    this.offset = null;
  }

  async read() {
    let skipFirst = false;
    if (this.offset === null) {
      const r = await sh('wc -c < "$1"', [this.file], this.on);
      const size = parseInt(r.stdout.trim(), 10) || 0;
      this.offset = Math.max(0, size - TAIL_BYTES);
      skipFirst = this.offset > 0;
      this.truncated = skipFirst;
    }
    const r = await exec("tail", ["-c", `+${this.offset + 1}`, this.file], { on: this.on });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "can't read the session log");
    const s = r.stdout;
    const cut = s.lastIndexOf("\n");
    // glass: one line longer than exec's 8 MiB output cap (an image in a tool result) never
    // shows its end here: step past what came and drop the rest of that line next time.
    if (cut < 0) {
      const bytes = Buffer.from(s, "utf8").length;
      if (bytes >= 7.5 * 1024 * 1024) { this.offset += bytes; this.partial = true; }
      return [];
    }
    const chunk = s.slice(0, cut + 1);
    this.offset += Buffer.from(chunk, "utf8").length;
    // The end of the line stepped past: up to the first line break.
    const whole = this.partial ? chunk.slice(chunk.indexOf("\n") + 1) : chunk;
    this.partial = false;
    const lines = whole.split("\n").filter(Boolean);
    if (skipFirst) lines.shift();
    return lines;
  }
}
