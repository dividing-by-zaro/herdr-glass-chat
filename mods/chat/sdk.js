// Asks Claude Code things the way the Claude app does: a short-lived
// `claude -p` in stream-json mode, sent control requests, read for their
// answers. It never touches the agent in the terminal.
import { exec } from "herdr";

// Sends each request in argv[3] (a JSON array) and prints the answers, plus
// the newest command list Claude announced: it adds plugins' and MCP servers'
// commands a moment after starting, so with settle > 0 it waits that long for them.
const PY = `
import json, subprocess, sys, threading, time, select
folder, sid, reqs, timeout, settle, delay = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), float(sys.argv[4]), float(sys.argv[5]), float(sys.argv[6])
args = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"]
if sid: args += ["--resume", sid, "--fork-session"]
p = subprocess.Popen(args, cwd=folder or None, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
threading.Timer(timeout, p.kill).start()
time.sleep(delay)
for i, r in enumerate(reqs):
    p.stdin.write(json.dumps({"type": "control_request", "request_id": "r%d" % i, "request": r}) + "\\n")
p.stdin.flush()
out = [None] * len(reqs)
commands, done = None, None
while True:
    if done is not None:
        left = done + settle - time.time()
        if left <= 0 or not select.select([p.stdout], [], [], left)[0]: break
    line = p.stdout.readline()
    if not line: break
    try: d = json.loads(line)
    except ValueError: continue
    if d.get("type") == "system" and d.get("subtype") == "commands_changed": commands = d.get("commands")
    if d.get("type") != "control_response": continue
    r = d.get("response", {}); i = int(str(r.get("request_id", "r-1"))[1:] or -1)
    if 0 <= i < len(out): out[i] = r.get("response") if r.get("subtype") == "success" else {"error": r.get("error", "failed")}
    if done is None and all(x is not None for x in out):
        done = time.time()
        if settle <= 0: break
print(json.dumps({"out": out, "commands": commands})); sys.stdout.flush()
try: p.stdin.close()
except Exception: pass
p.kill()
import os; os._exit(0)
`;

export async function control(folder, session, requests, { on = null, timeout = 45, settle = 0, delay = 0, withCommands = false } = {}) {
  const r = await exec("python3", ["-c", PY, folder ?? "", session ?? "", JSON.stringify(requests), String(timeout), String(settle), String(delay)], { on });
  let res;
  try { res = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { res = { out: requests.map(() => ({ error: r.stderr.trim() || "no answer" })), commands: null }; }
  return withCommands ? res : res.out;
}

// What Claude offers in a folder: its commands (with the ones plugins and MCP
// servers add) and its models, from the reply to the SDK's initialize.
export async function claudeInfo(folder, on) {
  const { out: [init], commands } = await control(folder, null, [{ subtype: "initialize" }], { on, timeout: 20, settle: 2.5, withCommands: true });
  if (!init || init.error) return null;
  return { ...init, commands: commands ?? init.commands ?? [] };
}

// The session a Claude log belongs to: its file name.
export const sessionOf = (file) => /([0-9a-f-]{36})\.jsonl$/.exec(file ?? "")?.[1] ?? null;

// Earlier sessions in a folder, newest first: { id, title, at (ms) }.
const SESSIONS = `
import json, os, sys, glob
d = os.path.expanduser("~/.claude/projects/" + "".join(c if c.isalnum() or c == "-" else "-" for c in sys.argv[1]))
out = []
for f in sorted(glob.glob(d + "/*.jsonl"), key=os.path.getmtime, reverse=True)[:60]:
    title, first = None, None
    try:
        with open(f, errors="replace") as fh:
            for line in fh:
                if '"aiTitle"' in line or '"customTitle"' in line or (first is None and '"type":"user"' in line):
                    try: x = json.loads(line)
                    except ValueError: continue
                    title = x.get("customTitle") or x.get("aiTitle") or title
                    c = (x.get("message") or {}).get("content")
                    if first is None and x.get("type") == "user" and not x.get("isMeta") and isinstance(c, str) and not c.startswith("<"): first = c
    except OSError: continue
    if title or first: out.append({"id": os.path.basename(f)[:-6], "title": (title or first).strip().split("\\n")[0][:120], "at": int(os.path.getmtime(f) * 1000)})
print(json.dumps(out))
`;

export async function listSessions(folder, on) {
  const r = await exec("python3", ["-c", SESSIONS, folder], { on });
  try { return JSON.parse(r.stdout); } catch { return []; }
}

// Codex: the same through its app-server (JSON-RPC over stdio), as the
// ChatGPT app does. Each call starts one, asks, and stops it.
const CODEX_PY = `
import json, subprocess, sys, threading, os
cwd, mode, arg = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
p = subprocess.Popen(["codex", "app-server"], cwd=cwd or None, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
def bail(o):
    print(json.dumps(o)); sys.stdout.flush(); p.kill(); os._exit(0)
threading.Timer(float(arg.get("timeout", 60)), lambda: bail({"error": "Codex didn't answer in time"})).start()
n = [0]
def send(o): p.stdin.write(json.dumps(o) + "\\n"); p.stdin.flush()
def req(method, params):
    n[0] += 1; send({"jsonrpc": "2.0", "id": n[0], "method": method, "params": params}); i = n[0]
    for line in p.stdout:
        try: d = json.loads(line)
        except ValueError: continue
        if d.get("id") == i and "method" not in d: return d
    bail({"error": "Codex stopped"})
req("initialize", {"clientInfo": {"name": "herdr-chat", "version": "1"}, "capabilities": {"experimentalApi": True}})
send({"jsonrpc": "2.0", "method": "initialized"})
bail({"out": [req(m, ps).get("result") for m, ps in arg["calls"]]})
`;

const codexRun = async (folder, mode, arg, on) => {
  const r = await exec("python3", ["-c", CODEX_PY, folder ?? "", mode, JSON.stringify(arg)], { on });
  try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return { error: r.stderr.trim() || "No answer" }; }
};

// Several app-server calls in one go: [[method, params], ...] → results.
export async function codexCalls(folder, calls, on) {
  const r = await codexRun(folder, "calls", { calls, timeout: 30 }, on);
  return r.out ?? calls.map(() => null);
}
