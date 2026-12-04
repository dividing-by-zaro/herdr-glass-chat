# Herdr Glass Chat

A chat window for [Herdr](https://herdr.dev) that replaces the terminal of a Claude Code or Codex agent, in a glass layout. It's a trimmed, restyled version of [naruse/herdr-chat](https://github.com/naruse/herdr-chat).

Everything it needs is in this repo: the chat, the glass layout and its theme, sidebar, status bar, notifications and Appearance dialog. You need only Herdr itself.

![The chat's message box, context meter and model picker](preview.png)

## What it does

- **Formatted replies**: markdown with headings, lists, tables and code blocks. Text is selectable, and code blocks have Copy and Play buttons.
- **A real message box**: multi-line, copy and paste, Enter to send and Shift+Enter for a new line. It also has the `/` command menu and `@` file mentions.
- **Images**: attach with **+**, drag them onto the chat, or paste a screenshot with ⌘V. Images the agent reads or makes show in the conversation.
- **Model and effort picker**: hover a model or an effort level to see what it does.
- **Context meter**: a bar showing how full the conversation's context is, with a break at 40%, where it auto-compacts.
- **Tool calls folded the way the Claude app does it**:
  - A group reads like "Ran 3 commands, read a file, edited 2 files".
  - Opened, it lists each call on one line.
  - Click a call to see its command and output.
- **Jump between your messages**: ↑ ↓ in the header, or ⌥↑ ⌥↓.
- **Search** the conversation: the header's search button, or ⌘F.
- **Questions as buttons**: the agent's permission prompts and questions, and the terminal's own pickers, show as choices you click.
- **Queued messages**: anything you send while the agent works shows as a queued bubble, with **Send now** and **Edit** for Claude.
- **Suggested replies**: when the agent finishes, up to three likely next messages show above the message box; tap one to send it.
- **Session names**: a session renames its tab when its name no longer fits what it's doing, unless you named the tab yourself.
- **Links and files**: links open in the file's default app (Markdown in Typora). Right-click a file for Open, Reveal in Finder and Copy path.

**Elsewhere in Herdr:**
- **Tab bar**: a new Claude Code or Codex agent opens in a chat, however it was started. Any other tab running one has a **Move to chat** button.
- **+ menu**: starts a terminal or an agent, without Antigravity, Cursor and Copilot.
- **Agents list**: clicking an agent that has a chat opens the chat.
- **Folders sidebar**: sessions sorted by the project folder they mostly work in (`contentgen`, `scenekit`…). Click a folder to show its sessions in the tab bar; its **+** starts a chat there. Folders you started chats in lately stay as shortcuts.
- **Tab bar**: shows only the sessions in the current folder.
- **Agents list**: grouped by folder.
- **Outputs panel**: beside Files and Changes, the pages, documents, videos and images a session made, newest first.
- **Files and Changes panels**: with the right-click file menu.
- **Terminal links**: ⌘-click a file to open it in its default app (Markdown in Typora); scripts and programs aren't run.
- **Closing**: closing a chat or its agent's terminal asks before ending the agent.

### Changes from herdr-chat

- Removed the side chat, the live progress card, and the cards for status, usage, memory, MCP, hooks and settings. Those commands go to the agent as typed.
- Removed the permission mode button, the emoji menu and the Show terminal buttons.
- One header: the pane's own shows the agent, the conversation's name, its status, ↑ ↓ and search.
- Added the context meter, the one-line tool-call groups and the message jumping.
- Bigger text (15 pt) and near-opaque menus.

## Install

```sh
git clone https://github.com/dividing-by-zaro/herdr-glass-chat
cd herdr-glass-chat
cp -R mods/* ~/.config/herdr-app/mods/
cp layouts/herdr-glass-chat.json ~/.config/herdr-app/layouts/
cp themes/herdr-glass.json ~/.config/herdr-app/themes/
herdr-app do layout.switch '{"name":"herdr-glass-chat"}'
```

Then merge `keys.json` into `~/.config/herdr-app/keys.json`. It puts New chat on ⌘N and moves a plain new space to ⌘⇧N.

**Requirements:**
- Herdr 0.1.20.
- `python3`, and `claude` and/or `codex`, on the machine where the agents run.

To keep your own layout instead, point its blocks at these mods:

| Block | Mod |
|---|---|
| tab bar | `herdr-glass-chat-tabs` |
| pane header | `herdr-glass-chat-pane` |
| folders sidebar | `herdr-glass-chat-spaces` |
| agents list | `herdr-glass-chat-agents` |

The chat itself needs no block.

## What's in it

| Folder | What it is |
|---|---|
| `mods/chat` | The chat |
| `mods/herdr-glass-chat-pane` | The pane header: the chat's agent, status, ↑ ↓ and search; closing asks first |
| `mods/herdr-glass-chat-tabs` | The tab bar: opens new agents in a chat, and **Move to chat** |
| `mods/herdr-glass-new-menu` | The tab bar's **+** menu |
| `mods/herdr-glass-chat-spaces` | The Folders sidebar |
| `mods/herdr-glass-chat-agents` | The agents list, grouped by folder, which opens an agent's chat |
| `mods/herdr-glass-outputs` | The Outputs panel |
| `mods/herdr-glass-files`, `mods/herdr-glass-changes` | Herdr's Files and Changes panels, with the file menu |
| `mods/herdr-glass-file-menu` | Open, Reveal in Finder, Copy path |
| `mods/herdr-glass-typora` | Terminal link handler: files open in their apps |
| `mods/herdr-glass-chrome` | The sidebar's top and bottom: brand, Settings, Appearance |
| `mods/herdr-glass-status` | The status bar |
| `mods/herdr-glass-toast` | Notifications |
| `mods/herdr-glass-bg` | The Appearance dialog: how see-through the glass is, and the background picture |
| `layouts/herdr-glass-chat.json` | The glass layout with the mods above |
| `themes/herdr-glass.json` | Its terminal colours |
| `keys.json` | New chat on ⌘N |

## What it reaches for

- It reads the agent's session log under `~/.claude/projects` or `~/.codex/sessions`, and sends what you type to its terminal with `hc send`.
- For the `/` menu it starts a short-lived `claude -p` (or `codex app-server`) that only lists commands and models. It sends no prompt.
- It copies attached and pasted files under `~/.config/herdr-app/data/chat/`.
- The first time the Appearance dialog opens, it copies the gradient pictures into `~/.config/herdr-app/backgrounds/`, so you can add your own there.
- It uses `osascript` and `pbcopy` on macOS, and `wl-clipboard`, `xclip`, `zenity` or `kdialog` on Linux.
- Suggested replies and session names come from OpenAI's `gpt-5.4-mini` (`mods/chat/ai.py`): it sends the last messages of a session. The key comes from `OPENAI_API_KEY`, else `~/Documents/github/contentgen/.env`; without one, both are simply off. It makes no other network requests of its own.

## Credits and licenses

- The chat is based on [naruse/herdr-chat](https://github.com/naruse/herdr-chat) (MIT, see `LICENSE-herdr-chat`). This repo's changes are MIT too (`LICENSE`).
- The `herdr-glass-*` mods are clones of Herdr's own mods: restyled for glass, and for the pane header, tab bar, spaces sidebar and agents list, with the chat's changes too. Herdr's mods are Apache-2.0 (`LICENSE-Herdr`).
- The background pictures in `mods/herdr-glass-bg` are plain gradients made for this repo (MIT).
- Icons are from [Lucide](https://lucide.dev) (ISC, `LICENSE-Lucide.txt` beside them).
