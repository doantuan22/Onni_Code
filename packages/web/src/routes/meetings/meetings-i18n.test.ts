import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { viMessages } from '@/lib/i18n/vi-messages'

const sources = ['meetings-route.tsx', 'meetings-loading.tsx', 'meeting-timeline.tsx'].map((name) => readFileSync(new URL(name, import.meta.url), 'utf8'))

describe('Meetings UI translation coverage', () => {
  it('routes readable JSX labels and accessibility strings through translation', () => {
    for (const source of sources) {
      expect(source.match(/>[\s]*[A-Za-z][^<>{]*<\/[A-Za-z]/g)).toBeNull()
      expect(source.match(/(?:aria-label|placeholder|title)="[A-Za-z][^"]*"/g)).toBeNull()
    }
  })

  it('ships Vietnamese entries for every literal t/tn key and status label', () => {
    const keys = new Set<string>()
    for (const source of sources) {
      for (const match of source.matchAll(/\bt\('([^']+)'/g)) keys.add(match[1]!)
      for (const match of source.matchAll(/\btn\([^,]+, '([^']+)', '([^']+)'/g)) { keys.add(match[1]!); keys.add(match[2]!) }
    }
    for (const status of ['Idle', 'Discussing', 'Waiting for you', 'Paused', 'Concluded', 'Thinking', 'Error', 'Proposed', 'Accepted', 'Rejected']) keys.add(status)
    expect([...keys].filter((key) => !Object.hasOwn(viMessages, key))).toEqual([])
  })
})
