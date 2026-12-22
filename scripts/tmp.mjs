// What a test makes, gone when its process ends: also when a test fails or the run is stopped.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// everything goes in a temp dir of the process's own, what the code under test and the servers it starts make too
const root = mkdtempSync(join(tmpdir(), 'qc-test-'))
process.env.TMPDIR = root
const children = []
process.on('exit', () => {
  for (const c of children) c.kill('SIGKILL')
  // a killed server can still be writing for a moment
  for (let i = 0; i < 50; i++) {
    try {
      rmSync(root, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
})
// no 'exit' event otherwise; `on`, as node --test and npm can both send it
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(1))

// a temp dir
export const tmpDir = (prefix) => mkdtempSync(join(root, prefix))

// a process it started
export function own(child) {
  children.push(child)
  return child
}
