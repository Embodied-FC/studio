import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assetName, files } from './starter_template.cjs'

const sourceRoot = process.env.EFC_STARTER_TEAM_ROOT
  ? resolve(process.env.EFC_STARTER_TEAM_ROOT)
  : fileURLToPath(new URL('../../starter-team/', import.meta.url))
const snapshotRoot = fileURLToPath(new URL('../templates/starter-team/', import.meta.url))
const check = process.argv.includes('--check')
const sources = files.map(file => {
  const source = join(sourceRoot, file)
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile())
    throw Error(`Missing Starter Team file: ${source}. Check out starter-team beside studio or set EFC_STARTER_TEAM_ROOT.`)
  return [assetName(file), readFileSync(source)]
})

const changed = []
for (const [file, bytes] of sources) {
  const snapshot = join(snapshotRoot, file)
  if (lstatSync(snapshot, { throwIfNoEntry: false })?.isFile() && bytes.equals(readFileSync(snapshot))) continue
  changed.push(file)
  if (!check) {
    mkdirSync(dirname(snapshot), { recursive: true })
    writeFileSync(snapshot, bytes)
  }
}
if (check && changed.length)
  throw Error(`Starter Team snapshot differs from source: ${changed.join(', ')}. Run npm run sync:starter-template.`)
console.log(check ? `Checked ${sources.length} Starter Team files.` : `Synced ${changed.length} Starter Team files.`)
