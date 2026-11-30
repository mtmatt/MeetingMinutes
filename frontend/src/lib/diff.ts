/**
 * What changed between two versions of a sentence, character by character
 * (code points, so Chinese and emoji count as one): runs of text that stayed,
 * were removed, or were added. Used to show an AI correction next to what was
 * heard. A correction changes a few words, so the result reads as "this
 * became that" rather than a scatter of single characters: a lone character
 * that happens to match between two changes is folded into them.
 */
export type DiffPart = { kind: "same" | "del" | "ins"; text: string };

/** Beyond this many character pairs, the whole sentence is shown as replaced. */
const MAX_CELLS = 400_000;

export function charDiff(before: string, after: string): DiffPart[] {
  const a = [...before];
  const b = [...after];
  // The common start and end need no table.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);

  const middle: DiffPart[] = [];
  if (x.length * y.length > MAX_CELLS) {
    if (x.length) middle.push({ kind: "del", text: x.join("") });
    if (y.length) middle.push({ kind: "ins", text: y.join("") });
  } else {
    // Longest common subsequence, then walked from the start.
    const n = x.length;
    const m = y.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) L[i]![j] = x[i] === y[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) {
        push(middle, "same", x[i]!);
        i++;
        j++;
      } else if (j < m && (i >= n || L[i]![j + 1]! >= L[i + 1]![j]!)) push(middle, "ins", y[j++]!);
      else push(middle, "del", x[i++]!);
    }
  }

  const parts: DiffPart[] = [];
  if (head) parts.push({ kind: "same", text: a.slice(0, head).join("") });
  for (const p of tidy(middle)) push(parts, p.kind, p.text);
  if (tail) push(parts, "same", a.slice(a.length - tail).join(""));
  return parts;
}

function push(parts: DiffPart[], kind: DiffPart["kind"], text: string) {
  const last = parts[parts.length - 1];
  if (last && last.kind === kind) last.text += text;
  else parts.push({ kind, text });
}

/**
 * Within a changed stretch: removed text before added text, and a single
 * matching character between two changes counted as changed, so "等入" →
 * "登入" style fixes stay one change and neighbouring fixes read as one.
 */
function tidy(parts: DiffPart[]): DiffPart[] {
  // Fold a one-character "same" between changes into them.
  const folded: DiffPart[] = [];
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k]!;
    const prev = parts[k - 1];
    const next = parts[k + 1];
    if (p.kind === "same" && [...p.text].length === 1 && prev && next && prev.kind !== "same" && next.kind !== "same") {
      folded.push({ kind: "del", text: p.text }, { kind: "ins", text: p.text });
    } else folded.push({ ...p });
  }
  // Each changed stretch: all of what was removed, then all of what was added.
  const out: DiffPart[] = [];
  let del = "";
  let ins = "";
  const flush = () => {
    if (del) push(out, "del", del);
    if (ins) push(out, "ins", ins);
    del = "";
    ins = "";
  };
  for (const p of folded) {
    if (p.kind === "same") {
      flush();
      push(out, "same", p.text);
    } else if (p.kind === "del") del += p.text;
    else ins += p.text;
  }
  flush();
  return out;
}
