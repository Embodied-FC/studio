const { createHash } = require('node:crypto')
const { existsSync } = require('node:fs')
const { lstat, readdir, realpath } = require('node:fs/promises')
const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path')
const { readGraphSource } = require('./source_graph_links.cjs')

const domains = ['game', 'skills', 'strategy', 'team', 'graph']
const policyRoot = 'src/brain/src'
const wiring = 'src/brain/cmake/policy_graphs.cmake'
const legacyRoot = 'tools/brain_studio/source'
const legacyModules = ['chase', 'leaves', 'receiver', 'striker']
const policyName = name => /^[A-Za-z_][A-Za-z0-9_]*\.py$/.test(name) && !name.endsWith('_nodes.py')
const projectBinding = 'node.*'

function treeFolder(root) {
  const current = join(root, policyRoot, 'behaviortree')
  return existsSync(current) ? current : join(root, 'src/brain/behavior_trees')
}

function policyBinding(root, source) {
  if (!root || !source || !existsSync(join(root, wiring))) return
  const rel = relative(root, source)
  if (isAbsolute(rel) || rel.split(sep).includes('..')) return
  const path = rel.split(sep).join('/')
  if (legacyModules.some(name => path === `${legacyRoot}/${name}.py`)) return 't2_nodes'
  const rest = path.startsWith(`${policyRoot}/`) && path.slice(policyRoot.length + 1).split('/')
  if (rest && rest.length > 1 && domains.includes(rest[0]) && policyName(rest.at(-1)) &&
      !rest.includes('__pycache__')) return rest[0] === 'graph' ? projectBinding : `${basename(source, '.py')}_nodes`
}

async function guardedStat(root, path, optional = false) {
  const target = join(root, path)
  const info = await lstat(target).catch(error => {
    if (optional && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info && (info.isSymbolicLink() || await realpath(target) !== target))
    throw Error(`原生策略路径必须位于当前工作区内，不能通过符号链接：${path}`)
  return info
}

async function discoverPolicies(workspace) {
  if (!workspace) return
  const root = await realpath(workspace)
  const marker = await guardedStat(root, wiring, true)
  if (marker && !marker.isFile()) throw Error(`原生策略构建文件无效：${wiring}`)
  const policies = new Map()
  async function walk(directory, optional) {
    const info = await guardedStat(root, directory, optional)
    if (!info) return
    if (!info.isDirectory()) throw Error(`原生策略目录无效：${directory}`)
    for (const entry of (await readdir(join(root, directory))).sort()) {
      if (entry === '__pycache__') continue
      const path = `${directory}/${entry}`
      const file = await guardedStat(root, path)
      if (file.isDirectory()) await walk(path)
      else if (entry.endsWith('.py') && !entry.endsWith('_nodes.py')) {
        if (!file.isFile() || !policyName(entry)) throw Error(`无效的原生策略文件：${path}`)
        const name = entry.slice(0, -3), binding = `${name}_nodes`
        if (policies.has(name)) throw Error(`原生策略文件名重复：${policies.get(name).source} 和 ${path}`)
        if (directory === `${policyRoot}/graph`) {
          policies.set(name, { name, source: path, binding: projectBinding })
          continue
        }
        const stub = `${directory}/${binding}.pyi`
        const signature = await guardedStat(root, stub, true)
        if (signature && !signature.isFile()) throw Error(`原生策略签名文件无效：${stub}`)
        policies.set(name, { name, source: path, stub: signature ? stub : undefined, binding })
      }
    }
  }
  for (const domain of domains) await walk(`${policyRoot}/${domain}`, true)
  if (policies.size) {
    if (!marker) throw Error(`缺少原生策略构建文件：${wiring}`)
    const shared = [...policies.values()].filter(item => item.binding === projectBinding)
    if (shared.length) {
      if (shared.length !== policies.size) throw Error('不能混用 graph/ 和旧的分散策略目录')
      const directory = `${policyRoot}/node`, projectStubs = []
      const folder = await guardedStat(root, directory, true)
      if (folder && !folder.isDirectory()) throw Error(`原生节点目录无效：${directory}`)
      for (const name of folder ? (await readdir(join(root, directory))).sort() : []) {
        if (!/^[A-Za-z]\w*_nodes\.pyi$/.test(name)) continue
        const path = `${directory}/${name}`
        if (!(await guardedStat(root, path)).isFile()) throw Error(`原生策略签名文件无效：${path}`)
        projectStubs.push(path)
      }
      return { layout: 'domain', policies: shared, projectStubs }
    }
    return { layout: 'domain', policies: [...policies.values()] }
  }
  if (!marker) return
  const legacy = await guardedStat(root, legacyRoot, true)
  if (!legacy) throw Error('未找到原生策略，请检查图源码并重新构建')
  if (!legacy.isDirectory()) throw Error(`原生策略目录无效：${legacyRoot}`)
  return { layout: 'legacy', policies: legacyModules.map(name => ({
    name, source: `${legacyRoot}/${name}.py`, stub: `${legacyRoot}/t2_nodes.pyi`, binding: 't2_nodes'
  })) }
}

async function policySession(workspace, root, xmlHash) {
  const identity = async () => {
    const layout = await discoverPolicies(root)
    if (!layout) return xmlHash
    const canonical = await realpath(root)
    const paths = new Set(layout.projectStubs)
    for (const stub of layout.projectStubs ?? []) {
      const stem = basename(stub, '.pyi')
      for (const ext of ['h', 'cpp']) {
        const path = `${policyRoot}/node/cpp/${stem}.${ext}`
        if ((await guardedStat(canonical, path, true))?.isFile()) paths.add(path)
      }
    }
    for (const { source, stub } of layout.policies) {
      paths.add(source)
      if (stub) paths.add(stub)
    }
    const files = [...paths].sort()
    for (const document of workspace.textDocuments ?? []) {
      if (!document.isDirty || document.isClosed || document.uri.scheme !== 'file') continue
      const path = document.uri.fsPath
      const local = relative(root, path).split(sep).join('/')
      const resolved = await realpath(path).catch(() => path)
      if (paths.has(local) || paths.has(relative(canonical, resolved).split(sep).join('/')) ||
          policyBinding(root, path))
        throw Error(`比赛策略尚未保存：${path}。请先保存并重新构建原生程序。`)
    }
    const hash = createHash('sha256').update(xmlHash)
    const sources = await Promise.all(files.map(file => readGraphSource(root, file)))
    await Promise.all(sources.map(file => file.verify()))
    for (const [index, { text }] of sources.entries())
      hash.update(`\0${files[index]}\0`).update(createHash('sha256').update(text).digest())
    return hash.digest('hex')
  }
  const hash = await identity()
  return { hash, async verify() {
    if (hash !== await identity()) throw Error('比赛策略在选择运行目标期间变化，请重新构建并重试')
  } }
}

module.exports = { discoverPolicies, policyBinding, policySession, projectBinding, treeFolder }
