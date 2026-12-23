'use strict'

const { copyFile, writeFile } = require('node:fs/promises')
const { isAbsolute, join } = require('node:path')
const { recipe: aoRecipe } = require('./recipe.cjs')

function registry(definitions) {
  const byId = new Map()
  for (const definition of definitions) {
    if (!definition.id || byId.has(definition.id) || typeof definition.prepare !== 'function')
      throw Error(`无效或重复的任务：${definition.id}`)
    byId.set(definition.id, Object.freeze(definition))
  }
  return Object.freeze({
    task(id) {
      const definition = byId.get(id)
      if (!definition) throw Error(`未注册的训练任务：${id}`)
      return definition
    }
  })
}

const tasks = registry([
  {
    id: 't2_ao',
    input({ scenario, options, settings }) {
      const cwd = settings.get('aoRoot'), python = settings.get('aoPython'), gait = settings.get('aoGait')
      if (![cwd, python, gait].every(v => typeof v === 'string' && isAbsolute(v)))
        throw Error('请先在设置里配置 brainStudio.aoRoot、aoPython 和 aoGait 的绝对路径')
      return { cwd, python, gait, config: aoRecipe(scenario, options, gait) }
    },
    async prepare({ settings, run, asset, input }) {
      const config = join(run, 'recipe.json')
      const script = join(run, 'ao.py')
      await writeFile(config, JSON.stringify(input.config, null, 2), { mode: 0o600 })
      await copyFile(asset('trainers/ao.py'), script)
      return { cwd: input.cwd, argv: [input.python, '-u', script, config],
        resources: { partition: settings.get('slurmPartition'), gpus: 1 } }
    }
  },
  {
    id: 'score',
    async prepare({ settings, run, asset }) {
      for (const file of ['run.cjs', 'index.cjs']) await copyFile(asset(`lab/${file}`), join(run, file))
      return { cwd: run, argv: ['node', join(run, 'run.cjs'), join(run, 'replay.scenario.json')],
        resources: { partition: settings.get('slurmPartition'), gpus: 0 } }
    }
  }
])

module.exports = { tasks, registry }
