export type MentionCandidate = { id: string; displayName: string; role?: string }

export function mentionCandidates(
  value: string,
  caret: number,
  participants: readonly MentionCandidate[],
): MentionCandidate[] {
  const beforeCaret = value.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret)
  if (!match) return []
  const query = (match[1] ?? '').toLocaleLowerCase()
  return participants.filter((participant) => participant.displayName.toLocaleLowerCase().includes(query))
}

export function applyMention(
  value: string,
  caret: number,
  participant: MentionCandidate,
): { value: string; caret: number } {
  const beforeCaret = value.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret)
  if (!match || match.index === undefined) return { value, caret }
  const tokenStart = match.index + (match[0].startsWith(' ') ? 1 : 0)
  const replacement = `@${participant.displayName} `
  const nextValue = `${value.slice(0, tokenStart)}${replacement}${value.slice(caret)}`
  return { value: nextValue, caret: tokenStart + replacement.length }
}

/** Participant ids tagged in `content`, by `@Display Name` (longest name first) or `@id`; mirrors the server parser. */
export function extractMentions(content: string, participants: readonly MentionCandidate[]): string[] {
  const found: string[] = []
  let rest = content
  for (const participant of [...participants].sort((a, b) => b.displayName.length - a.displayName.length)) {
    const escaped = participant.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const next = rest.replace(new RegExp(`@${escaped}(?![\\p{L}\\p{N}_-])`, 'giu'), ' ')
    if (next !== rest) { found.push(participant.id); rest = next }
  }
  for (const match of rest.matchAll(/@([a-z0-9_-]+)/gi)) {
    const id = participants.find((participant) => participant.id === match[1]!.toLowerCase())?.id
    if (id && !found.includes(id)) found.push(id)
  }
  return found
}
