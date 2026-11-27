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
