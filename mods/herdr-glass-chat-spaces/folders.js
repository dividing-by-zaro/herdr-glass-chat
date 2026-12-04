// glass: which project folder a session works in, shared by the Herdr Glass mods (a copy of
// this file sits in each mod that needs it: herdr-glass-chat-tabs, -spaces, -agents, -outputs).
// The chat works out a session's main folder from the files it touches and publishes it as
// shared("glass.folder:<terminal>"); without that, a terminal's own folder decides.
import { shared, terminals, panes, home } from "herdr";

// Folders that hold projects rather than being one: a session started in one of these
// works in the folder under it that it touches.
export const containers = () => {
  const h = home();
  return [`${h}/Documents/github`, `${h}/Documents`, `${h}/Desktop`, `${h}/Downloads`, h];
};

const trim = (p) => (p ?? "").replace(/\/+$/, "") || "/";

// The project a path is in: the folder under the deepest container that holds it, or the
// path itself when it's outside them all. Null for a container itself.
export function projectOf(path) {
  if (!path) return null;
  const p = trim(path.startsWith("~/") ? `${home()}/${path.slice(2)}` : path);
  for (const c of containers()) {
    if (p === c) return null;
    if (p.startsWith(c + "/")) return `${c}/${p.slice(c.length + 1).split("/")[0]}`;
  }
  return p;
}

const named = (path, machine) => (path ? { path, name: path.split("/").pop(), machine: machine ?? null, key: `${machine ?? ""}:${path}` } : null);

// A terminal's folder: the chat's finding, else where it runs (a container stays itself).
export function folderOfTerminal(address, all = terminals()) {
  const found = shared(`glass.folder:${address}`);
  if (found?.path) return named(found.path, machineOf(address));
  const t = all.find((x) => x.address === address);
  const cwd = t?.foreground?.cwd ?? t?.cwd;
  return cwd ? named(projectOf(cwd) ?? trim(cwd), machineOf(address)) : null;
}

export const machineOf = (address) => (address?.includes("/") ? address.split("/")[0] : null);

// A tab's session terminal: its agent (or the agent its chat shows, even one that stepped
// out to a hidden tab), else its first terminal.
export function terminalOfTab(tabId, ps = panes(), all = terminals()) {
  const inTab = ps.filter((p) => p.tab === tabId);
  for (const p of inTab) if (p.mod === "chat") { const t = shared(`chat.head:${p.pane}`)?.term; if (t) return t; }
  const agent = inTab.find((p) => p.terminal && (p.program?.agent || p.status));
  if (agent) return agent.terminal;
  const bare = tabId.includes("/") ? tabId.split("/").pop() : tabId;
  const away = all.find((t) => t.state === "live" && t.labels?.["chat.tab"] === bare);
  if (away) return away.address;
  return inTab.find((p) => p.terminal)?.terminal ?? null;
}

export function folderOfTab(tabId, ps = panes(), all = terminals()) {
  const term = terminalOfTab(tabId, ps, all);
  if (term) return folderOfTerminal(term, all);
  const cwd = ps.find((p) => p.tab === tabId && p.cwd)?.cwd;
  return cwd ? named(projectOf(cwd) ?? trim(cwd), null) : null;
}
