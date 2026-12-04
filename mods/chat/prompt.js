// Reads a question an agent asks on its terminal screen (a trust or
// permission prompt): the question's text and its choices, if it has any.

const MARKER = /^(\s*)([❯›>])\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;
const HINT = /(Enter to (confirm|select)|Esc to (cancel|exit)|↑\/↓|to navigate)/i;
const RULE = /^\s*[─━—\-▔▁═]{8,}\s*$/;
// A boxed question's side borders ("│ text │"), drawn on each wrapped line.
const BORDER = /^\s*[│┃]\s?|\s?[│┃]\s*$/g;
// Claude's multi-question header: "← ☐ Tab bar  ☐ Model use  ✔ Submit →".
// One question alone has no arrows: "☐ Card check".
const STEPS = /^\s*(?:←.*[☐☒✔✓□■].*→|[☐☒□■]\s+\S[^│]*)\s*$/;
const BOX = /^[☐☒✔✓□■]$/;

// The header's steps: [{ label, done }], the Submit step left out.
function steps(line) {
  const parts = line.replace(/^\s*←|→\s*$/g, "").split(/([☐☒✔✓□■])/).map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (!BOX.test(parts[i])) continue;
    const label = parts[i + 1] && !BOX.test(parts[i + 1]) ? parts[i + 1] : "";
    if (label && !/^submit$/i.test(label)) out.push({ label, done: /[☒✔✓■]/.test(parts[i]) });
  }
  return out;
}

// A menu waiting at the bottom of the screen: its hint line ("Enter to confirm ·
// Esc to cancel") is among the last lines. "form" when ←/→ change its values,
// which a pick-one list can't show.
export function menuAtBottom(screen) {
  let lines = (screen ?? "").split("\n").filter((l) => l.trim());
  // Claude keeps its input box (a rule, ❯, a rule, its footer) under the menu.
  const rules = lines.flatMap((l, i) => (RULE.test(l) ? [i] : []));
  const box = rules.at(-2);
  if (box !== undefined && lines.length - box <= 6 && /^\s*❯/.test(lines[box + 1] ?? "")) lines = lines.slice(0, box);
  const hint = lines.slice(-2).find((l) => HINT.test(l));
  return hint ? (/←|→|to change/.test(hint) ? "form" : "menu") : null;
}

// { question, options: [text], selected } or null when the screen has no menu.
export function parsePrompt(screen) {
  // A ✔ marks the current choice; read it as an indent, so its line lines up.
  const current = new Set();
  const lines = (screen ?? "").split("\n").map((l, i) => {
    const m = /^(\s*(?:[❯›>]\s+)?)[✔✓]\s/.exec(l);
    if (!m) return l;
    current.add(i);
    return m[1] + "  " + l.slice(m[0].length);
  });
  const at = lines.findLastIndex((l) => MARKER.test(l) && !HINT.test(l));
  if (at < 0) return null;
  // Unselected options sit where the marker's text starts; deeper lines continue one.
  const indent = MARKER.exec(lines[at])[0].length;
  const depth = (l) => l.length - l.trimStart().length;
  const isOption = (l) => MARKER.test(l) || (l.trim() && depth(l) === indent && !HINT.test(l) && !RULE.test(l));
  const continues = (l) => l.trim() && depth(l) > indent && !HINT.test(l) && !RULE.test(l);

  let first = at;
  while (first > 0 && (isOption(lines[first - 1]) || continues(lines[first - 1]))) first--;
  while (first < at && !isOption(lines[first])) first++;
  let last = at;
  while (last + 1 < lines.length && (isOption(lines[last + 1]) || continues(lines[last + 1]))) last++;
  // Each choice: its first line is the label, the lines under it the description.
  const items = [];
  let selected = 0;
  for (let i = first; i <= last; i++) {
    const l = lines[i];
    const text = l.replace(MARKER, "").replace(NUMBER, "").trim();
    if (!isOption(l)) { const it = items[items.length - 1]; it.desc = it.desc ? `${it.desc} ${text}` : text; continue; }
    if (i === at) selected = items.length;
    items.push({ label: text, desc: "", current: current.has(i), other: /^(type something|other)\.?$/i.test(text) });
  }
  if (items.length < 2) return null;
  const options = items.map((o) => [o.label, o.desc].filter(Boolean).join(" ") + (o.current ? " ✓" : ""));

  // The question: what's above the options, back to the last rule line.
  let top = first;
  while (top > 0 && !RULE.test(lines[top - 1])) top--;
  const above = lines.slice(top, first);
  const header = above.find((l) => STEPS.test(l));
  const question = reflow(above.filter((l) => !STEPS.test(l)).map((l) => l.replace(BORDER, "")));
  const st = header ? steps(header) : [];
  // The step on screen: the first not yet answered.
  const step = st.findIndex((x) => !x.done);
  return { question, options, items, selected, steps: st, step };
}

// Terminal-wrapped text as paragraphs.
export function reflow(lines) {
  return lines.map((l) => l.trim()).join("\n").replace(/\n{2,}/g, "\u0000").replace(/\n/g, " ")
    .split("\u0000").map((p) => p.trim()).filter(Boolean).join("\n\n");
}

// The keys that move the selection from `from` to `to` and confirm it.
export function choose(from, to) {
  const keys = Array(Math.abs(to - from)).fill(to > from ? "down" : "up");
  return [...keys, "enter"];
}
