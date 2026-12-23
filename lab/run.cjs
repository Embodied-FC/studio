'use strict'

const { readFileSync } = require('node:fs')
const { analyze, renderReport } = require('./index.cjs')

try {
  const [file, format, ...extra] = process.argv.slice(2)
  if (!file || (format && format !== '--json') || extra.length)
    throw Error('Usage: node lab/run.cjs <scenario.json> [--json]')
  const scenario = JSON.parse(readFileSync(file, 'utf8'))
  process.stdout.write(format ? JSON.stringify(analyze(scenario), null, 2) + '\n' : renderReport(scenario))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
