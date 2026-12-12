const NAME_SPLIT_RE = /[,，、;\n]+/;

export function normalizeName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function parseMeetingNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(NAME_SPLIT_RE)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = normalizeName(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function primaryMeetingName(raw: string | null | undefined): string | null {
  return parseMeetingNames(raw)[0] ?? null;
}

export function effectiveMeetingNames(
  userMeetingName: string | null | undefined,
  meetingOverride: string | null | undefined,
): string[] {
  const account = parseMeetingNames(userMeetingName);
  const override = parseMeetingNames(meetingOverride);
  if (override.length === 0) return account;
  const overrideNorms = new Set(override.map(normalizeName));
  if (account.some((a) => overrideNorms.has(normalizeName(a)))) {
    const combined = [...override];
    for (const a of account) {
      if (!overrideNorms.has(normalizeName(a))) combined.push(a);
    }
    return combined;
  }
  return override;
}

export function speakerMatchesNames(speakerName: string, names: string[]): boolean {
  if (!names.length) return false;
  const norm = normalizeName(speakerName);
  return names.some((n) => normalizeName(n) === norm);
}
