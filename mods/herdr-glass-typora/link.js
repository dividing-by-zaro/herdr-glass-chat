// glass: a Cmd-click (Ctrl-click) on a file in a terminal opens it in its default app (a
// video in QuickTime, say), and a Markdown file in Typora (macOS and Linux).
// Passed on to Herdr's usual opener: another machine's file, a link to a line (foo.ts:42,
// which an editor should take), anything that would run rather than open (an executable,
// an app, a script or installer), and any click the desktop couldn't open.
import { exec, window } from "herdr";

const RUNS = /\.(app|command|tool|pkg|mpkg|terminal|workflow|action|scpt|scptd|applescript|sh|bash|zsh|py|rb|pl|exe|bat|cmd|msi|ps1|desktop|appimage|run|bin|jar)$/i;

export async function handleLink({ link, source }) {
  const platform = window()?.platform;
  if (!link.path || source.machine || link.line != null || RUNS.test(link.path)) return "pass";
  if (platform !== "macos" && platform !== "linux") return "pass";
  try {
    const r = await exec("sh", ["-c", `
      [ -d "$1" ] && exit 1
      [ -x "$1" ] && case "$1" in *.*) ;; *) exit 1;; esac
      case "$1" in *.md|*.MD|*.markdown|*.mdown|*.mkd) md=1;; *) md=;; esac
      if [ "$(uname)" = Darwin ]; then
        if [ -n "$md" ]; then open -a Typora "$1" 2>/dev/null || open "$1"; else open "$1"; fi
      elif [ -n "$md" ] && command -v typora >/dev/null 2>&1; then (typora "$1" >/dev/null 2>&1 &)
      else xdg-open "$1" >/dev/null 2>&1; fi`, "sh", link.path], { timeout: 20000 });
    return r.code === 0 ? "handled" : "pass";
  } catch {
    return "pass";
  }
}
