// A single full stop ends an English sentence only before space, a closing
// delimiter or the end of the reply. Leave decimal numbers and domains intact.
const sentenceEnd = /(?:[。！？!?]|…{2,}|\.{3,}|\.(?=[\s\p{Pe}\p{Pf}"']|$))[。！？!?….\p{Pe}\p{Pf}"']*|[\r\n]+/gu;
const clauseEnd = /[，,、；;]+[\p{Pe}\p{Pf}"']*/gu;
const length = text => Array.from(text).length;
const spokenLength = text => text.match(/[\p{L}\p{N}\p{Extended_Pictographic}]/gu)?.length ?? 0;

function collect(text, pattern) {
  const parts = [];
  let start = 0, cursor = 0, letters = 0;
  for (const match of text.matchAll(pattern)) {
    letters += spokenLength(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    if (letters < 3) continue;
    // A straight quote can also open the next sentence, e.g. 】"Hello!"
    if (/[\p{Pe}\p{Pf}]"$/u.test(match[0]) && /[\p{L}\p{N}]/u.test(text.charAt(cursor))
        && !text.slice(start, cursor - 1).includes('"')) cursor--;
    parts.push(text.slice(start, cursor));
    start = cursor;
    letters = 0;
  }
  const rest = text.slice(start);
  if (!parts.length || letters + spokenLength(rest) >= 3) {
    parts.push(rest);
  } else {
    parts[parts.length - 1] += rest;
  }
  return parts;
}

// Keep adjacent clauses together and cut nearest the remaining average.
// Only trim at the final cut so joined English sentences keep their spaces.
function balance(parts, count) {
  if (parts.length <= count) return parts;
  const sizes = parts.map(length);
  const groups = [];
  let remaining = sizes.reduce((a, b) => a + b), start = 0;
  for (let slots = count; slots > 1; slots--) {
    const target = remaining / slots;
    let end = start + 1, size = sizes[start];
    while (end <= parts.length - slots && Math.abs(size + sizes[end] - target) < Math.abs(size - target)) {
      size += sizes[end++];
    }
    groups.push(parts.slice(start, end).join(''));
    remaining -= size;
    start = end;
  }
  groups.push(parts.slice(start).join(''));
  return groups;
}

export function splitBubbleSegments(text, { maxSegments = 4 } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const limit = Number.isInteger(maxSegments) ? Math.min(4, Math.max(1, maxSegments)) : 4;
  text = text.trim();
  if (limit === 1) return [text];
  let parts = collect(text, sentenceEnd);
  if (parts.length > limit) {
    // Keep the opening greeting on its own even when several lines follow.
    parts = [parts[0], ...balance(parts.slice(1), limit - 1)];
  } else if (parts.length === 1 && length(text) > 65) {
    parts = balance(collect(text, clauseEnd), Math.min(limit, 3, Math.ceil(length(text) / 65)));
  }
  return parts.map(part => part.trim());
}
