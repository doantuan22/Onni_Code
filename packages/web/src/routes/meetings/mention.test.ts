import { describe, expect, it } from 'vitest'
import { applyMention, mentionCandidates } from './mention'

describe('meeting composer mentions', () => {
  const participants = [
    { id: 'ada', displayName: 'Ada Lovelace' },
    { id: 'grace', displayName: 'Grace Hopper' },
  ]

  it('filters the mention token immediately before the caret', () => {
    expect(mentionCandidates('Please ask @ada', 15, participants)).toEqual([participants[0]])
    expect(mentionCandidates('Please ask @', 12, participants)).toEqual(participants)
    expect(mentionCandidates('Please ask @ada later', 16, participants)).toEqual([])
  })

  it('replaces the active token and returns the new caret position', () => {
    expect(applyMention('Ask @gr', 7, participants[1]!)).toEqual({
      value: 'Ask @Grace Hopper ',
      caret: 18,
    })
  })
})
