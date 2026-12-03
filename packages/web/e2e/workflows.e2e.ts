import { existsSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { AgentBrowser, readTestEnv } from './agent-browser'

/**
 * The workflow YAML editor end-to-end against the shared dry-run environment: a new file with its
 * drawing, live server validation, and Save (a real `version: 2` file lands in
 * `.ai/onni/workflows/`, read back here). The saved file is removed in afterAll so a developer's
 * repo stays clean.
 */

const sessionId = `e2e-workflows-${process.pid}`
const DESKTOP = { width: 1440, height: 900 }
const repoRoot = resolve(import.meta.dirname, '../../..')
const FLOW = 'e2e-yaml-flow'
const savedPath = resolve(repoRoot, `.ai/onni/workflows/${FLOW}.yaml`)
const BOX = 'textarea[aria-label="Workflow YAML"]'

let browser: AgentBrowser
let baseUrl: string

beforeAll(() => {
  baseUrl = readTestEnv().baseUrl
  rmSync(savedPath, { force: true })
  browser = AgentBrowser.open(sessionId)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
})

afterAll(() => {
  rmSync(savedPath, { force: true })
  browser?.close()
})

const nodeIds = `[...document.querySelectorAll('.react-flow__node')].map((n) => n.dataset.id).sort().join(',')`
const saveButton = `[...document.querySelectorAll('header button')].find((b) => b.textContent.trim() === 'Save')`

describe('workflow YAML editor against the live dry-run server', () => {
  it('opens a new file beside its drawing', () => {
    browser.goto(`${baseUrl}/workflows`)
    browser.waitForFunction(`${nodeIds} === 'end,start,work'`)
    expect(browser.count(BOX)).toBe(1)
  })

  it('redraws pasted YAML and saves a version: 2 file the server can load back', () => {
    browser.fill(
      BOX,
      [
        'version: 2',
        `name: ${FLOW}`,
        'nodes:',
        '  - { id: start, type: start }',
        '  - { id: gate, type: gate.human, message: Ship it? }',
        'edges:',
        '  - { from: start, to: gate }',
      ].join('\n'),
    )
    browser.waitForFunction(`${nodeIds} === 'gate,start'`)
    // Save stays disabled until the debounced server validation of the new text settles.
    browser.waitForFunction(`${saveButton}?.disabled === false`)
    browser.evaluate(`${saveButton}.click()`)
    browser.waitForFunction(`location.pathname.endsWith('/workflows/${FLOW}')`)
    expect(existsSync(savedPath)).toBe(true)
    const doc = parse(readFileSync(savedPath, 'utf8')) as { version: number; nodes: { id: string }[] }
    expect(doc.version).toBe(2)
    expect(doc.nodes.map((n) => n.id)).toContain('gate')
  })
})
