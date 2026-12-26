import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

import { maxWorkers } from '../../scripts/vitest-limits.ts'

const globalSetup = fileURLToPath(new URL('../../scripts/vitest-global-setup.ts', import.meta.url))

// Node environment on purpose: nothing in the api-client may need a DOM to be tested, and a
// jsdom here would hide an accidental browser-only dependency in a package that the Node
// service imports too.
export default defineConfig({
  test: {
    name: 'api-client',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    maxWorkers,
    globalSetup: [globalSetup],
  },
})
