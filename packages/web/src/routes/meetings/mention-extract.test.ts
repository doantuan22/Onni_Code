import { describe, expect, it } from 'vitest'
import { extractMentions } from './mention'

const participants = [
  { id: 'claude', displayName: 'Claude' },
  { id: 'claude-code', displayName: 'Claude Code' },
  { id: 'ada', displayName: 'Ada Lovelace' },
]

describe('extractMentions', () => {
  it('does not also tag a shorter name that prefixes the tagged one', () => {
    expect(extractMentions('@Claude Code, check this', participants)).toEqual(['claude-code'])
    expect(extractMentions('@Claude check this', participants)).toEqual(['claude'])
  })
  it('accepts ids and returns nothing for untagged text', () => {
    expect(extractMentions('@ada and @Claude', participants)).toEqual(['claude', 'ada'])
    expect(extractMentions('hello room', participants)).toEqual([])
  })
})
