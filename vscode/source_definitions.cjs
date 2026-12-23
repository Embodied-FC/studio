const { readdir, realpath } = require('node:fs/promises')
const { dirname, join, relative } = require('node:path')
const { readGraphSource } = require('./source_graph_links.cjs')
const { validBindingNames } = require('./source_bindings.cjs')

// Only look in the owning module. A similarly named symbol in another
// library or checkout is never a substitute for a missing implementation.
async function nativeDefinition(root, source, module, name) {
  if (!validBindingNames([module]) || !/^[A-Za-z_]\w*$/.test(name)) return
  const folder = relative(root, dirname(source))
  const qualified = module.startsWith('node.')
  const base = qualified ? join(dirname(folder), 'node', 'cpp', module.slice(5)) :
    join(folder, module.replace(/_nodes$/, ''))
  const pattern = new RegExp(`\\b${name}\\s*(?:\\(|=)`)
  const registration = new RegExp(`\\bBRAIN_NODE(?:_ROLE)?\\s*\\(\\s*${name}\\s*,`)
  for (const suffix of ['.h', '.hpp', '.cpp']) {
    const file = await readGraphSource(root, base + suffix, true)
    if (!file) continue
    const rows = sourceLines(file.text)
    let line = rows.findIndex(row => pattern.test(row) && !/^\s*(?:if\b|return\b)/.test(row))
    if (line < 0) line = rows.findIndex(row => registration.test(row))
    if (line >= 0) {
      const alias = rows[line].match(/\bconstexpr\s+auto\s*&\s*\w+\s*=\s*((?:\w+::)+)(\w+)\s*;/)
      if (qualified && folder === join('src', 'brain', 'src', 'graph') && alias) {
        const target = await inlineAlias(root, rows, alias[1].slice(0, -2), alias[2])
        if (target) {
          await file.verify()
          return target
        }
      }
      return { file, line: line + 1 }
    }
  }
}

// T2 exports some existing inline algorithms by reference. Follow only local
// quoted headers and the declared namespace; otherwise keep the binding site.
async function inlineAlias(root, rows, scope, name) {
  const alias = new RegExp(`^\\s*namespace\\s+${scope}\\s*=\\s*([\\w:]+)\\s*;`)
  for (const row of rows) scope = row.match(alias)?.[1] ?? scope
  const namespace = new RegExp(`^\\s*namespace\\s+(?:brain::)?${scope}\\s*(?:\\{|$)`)
  const definition = new RegExp(`^\\s*inline\\s+[\\w:]+\\s+${name}\\s*\\(`)
  const seen = new Set()
  let bytes = 0
  async function follow(lines, depth) {
    if (!depth) return
    for (const row of lines) {
      const header = row.match(/^\s*#\s*include\s+"((?:\w+\/)+\w+\.h(?:pp)?)"/)?.[1]
      if (!header || seen.has(header) || seen.size >= 16) continue
      seen.add(header)
      const folder = header.startsWith('brain/') ? 'include' : 'native'
      const file = await readGraphSource(root, `src/brain/${folder}/${header}`, true)
      if (!file || (bytes += file.bytes.length) > 2_000_000) continue
      const body = sourceLines(file.text)
      const start = body.findIndex(line => namespace.test(line))
      const line = start >= 0 ? body.findIndex((line, i) => i > start && definition.test(line)) : -1
      if (line >= 0) return { file, line: line + 1 }
      const nested = await follow(body, depth - 1)
      if (nested) return nested
    }
  }
  return follow(rows, 3)
}

function sourceLines(text) {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, comment => comment.replace(/[^\n]/g, ' ')).split('\n')
}

// Prefer a BT task's implementation over its registration. Names come
// from the parsed tree, never from a path supplied by the webview.
async function taskDefinition(root, source, name) {
  if (!/^[A-Za-z_]\w*$/.test(name) || name.length > 128) return
  const tree = relative(root, source).replaceAll('\\', '/')
  if (!tree.startsWith('src/brain/src/behaviortree/') && !tree.startsWith('src/brain/behavior_trees/')) return
  const base = tree.startsWith('src/brain/src/behaviortree/') ? 'src/brain/native' : 'src/brain/src'
  const canonical = await realpath(root)
  const paths = []
  for (const folder of [join(base, 'behavior'), 'src/brain/include/brain/behavior']) {
    const directory = join(canonical, folder)
    if (await realpath(directory).catch(() => '') !== directory) continue
    for (const file of (await readdir(directory)).sort()) {
      if (/\.(?:cpp|hpp|h)$/.test(file)) paths.push(join(folder, file))
    }
  }
  if (paths.length > 96) throw Error('行为树任务目录超过 96 个文件')
  paths.push(join(base, 'ros/behavior/brain_tree_registry.cpp'))
  const implementation = new RegExp(`\\b(?:${name}::(?:tick|onStart)\\s*\\(|(?:class|struct)\\s+${name}\\b[^;]*:)`)
  const registration = new RegExp(`\\bregister(?:Builder|NodeType|SimpleAction)(?:<[^;]*?>)?\\s*\\(\\s*"${name}"`)
  const landmark = new RegExp(`\\badd\\s*\\(\\s*"${name}"\\s*,\\s*Pattern::`)
  let fallback, total = 0
  for (const path of paths) {
    const file = await readGraphSource(root, path, true)
    if (!file) continue
    if ((total += file.bytes.length) > 4_000_000) throw Error('行为树任务源码超过 4 MB')
    const lines = sourceLines(file.text)
    const line = lines.findIndex(row => implementation.test(row))
    if (line !== -1) return { file, line: line + 1 }
    const factory = lines.findIndex(row => registration.test(row) || landmark.test(row))
    if (factory !== -1) fallback = { file, line: factory + 1 }
  }
  return fallback
}

async function bindingDefinition(root, source, bindings, definition) {
  const { id, binding, definitionLine } = definition
  const shared = bindings?.library?.files.get(binding)
  if (shared) await shared.verify()
  if (definition.native) {
    const cpp = await nativeDefinition(root, source, binding, id)
    if (cpp) return cpp
  }
  const local = bindings?.files.find(item => item.module === binding)
  if (local && !definition.shared) {
    const path = relative(await realpath(root), local.path)
    return { file: await readGraphSource(root, path), line: definitionLine }
  }
  if (shared) return { file: shared, line: definitionLine }
  throw Error(`无法定位 ${binding}.${id} 的声明，请刷新蓝图`)
}

module.exports = { bindingDefinition, nativeDefinition, taskDefinition }
