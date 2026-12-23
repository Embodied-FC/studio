const { constants } = require('node:fs')
const { lstat, open, readdir, realpath } = require('node:fs/promises')
const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path')
const { readGraphSource } = require('./source_graph_links.cjs')

const moduleName = /^[A-Za-z_][A-Za-z0-9_]*$/
const projectName = /^node\.[A-Za-z][A-Za-z0-9_]*$/
const projectGraph = path => basename(dirname(path)) === 'graph'
const maxFiles = 16, maxFileBytes = 512 * 1024, maxTotalBytes = 2 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const inside = (root, path) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
const samePath = (a, b) => relative(a, b) === ''
const fileStat = path => lstat(path, { bigint: true })
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const changed = name => Error(`C++ 节点绑定已更新：${name}，请等待蓝图刷新`)
const dirtyBinding = path => Error(`C++ 节点绑定有未保存的修改：${path}，请保存或撤销修改`)
const canonicalPath = path => realpath(path).catch(() => undefined)
const optionalStat = path => fileStat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error
})

function validBindingNames(names) {
  return Array.isArray(names) && names.every(name => typeof name === 'string' &&
    name.length <= 128 && (projectName.test(name) || (name.endsWith('_nodes') && moduleName.test(name)))) &&
    new Set(names).size === names.length
}

function checkBindingCount(names) {
  if (names.length > maxFiles) throw Error(`C++ 节点绑定超过 ${maxFiles} 个`)
}

async function bindingDirectory(sourcePath, workspacePath) {
  const [root, directory] = await Promise.all([realpath(workspacePath), realpath(dirname(sourcePath))])
  if (!inside(root, directory)) throw Error('源码目录位于当前工作区之外，无法读取 C++ 节点绑定')
  return directory
}

async function nodeDirectory(sourcePath, workspacePath, optional = false) {
  const root = await realpath(workspacePath)
  const graph = await bindingDirectory(sourcePath, workspacePath)
  if (!projectGraph(sourcePath) || basename(graph) !== 'graph' || !inside(root, dirname(graph)) ||
      !samePath(graph, join(root, relative(workspacePath, dirname(sourcePath)))))
    throw Error('项目节点需要工作区内同级的 graph/ 和 node/ 目录')
  const directory = join(dirname(graph), 'node')
  const info = await optionalStat(directory)
  if (optional && !info) return
  if (!info?.isDirectory() || !samePath(directory, await realpath(directory)))
    throw Error('项目节点目录 node/ 必须是当前工作区内的真实目录，不能是符号链接')
  return directory
}

// Unused modules are editor suggestions, not inputs to the running policy.
async function readProjectNodes({ sourcePath, workspacePath, documents, signal, requireStub }) {
  const directory = await nodeDirectory(sourcePath, workspacePath, true)
  if (!directory) return
  const candidates = new Map()
  for (const file of (await readdir(directory)).sort()) {
    if (!/^[A-Za-z][A-Za-z0-9_]*\.pyi?$/.test(file)) continue
    const module = `node.${file.split('.')[0]}`
    if (module.length > 128 || (requireStub && !/^[A-Za-z]\w*_nodes\.pyi$/.test(file))) continue
    if (!candidates.has(module) || file.endsWith('.pyi')) candidates.set(module, file)
  }
  if (candidates.size > 128) throw Error('项目节点库超过 128 个模块')
  const texts = Object.create(null), files = new Map()
  const root = await realpath(workspacePath)
  let total = 0
  for (const [name, file] of candidates) {
    signal?.throwIfAborted()
    const source = await readGraphSource(workspacePath, relative(root, join(directory, file)))
    if (source.bytes.length > maxFileBytes || (total += source.bytes.length) > maxTotalBytes)
      throw Error('项目节点库超过大小限制（单个 512 KiB，总计 2 MiB）')
    if (documents().some(doc => !doc.isClosed && doc.isDirty && doc.uri.fsPath === source.path)) continue
    texts[name] = source.text
    files.set(name, source)
  }
  return { texts, files }
}

async function checkDirty(files, documents) {
  for (const document of documents()) {
    if (document.uri.scheme !== 'file' || document.isClosed || !document.isDirty) continue
    const path = await canonicalPath(document.uri.fsPath)
    if (document.isDirty && !document.isClosed && files.some(file =>
      samePath(file.path, document.uri.fsPath) || (path && samePath(file.path, path))))
      throw dirtyBinding(document.uri.fsPath)
  }
}

async function bindingForDocument(files, document) {
  if (document.uri.scheme !== 'file') return false
  if (files.some(file => samePath(file.path, document.uri.fsPath))) return true
  const path = await canonicalPath(document.uri.fsPath)
  if (!path) return false
  const candidates = await Promise.all(files.map(file => canonicalPath(file.path)))
  return candidates.some(candidate => candidate && samePath(candidate, path))
}

async function readBindings({ names, sourcePath, workspacePath, documents, watch, signal, requireStub = false }) {
  if (!validBindingNames(names)) throw Error('C++ 节点绑定名称无效')
  checkBindingCount(names)
  const directory = await bindingDirectory(sourcePath, workspacePath)
  const project = names.some(name => projectName.test(name))
    ? await nodeDirectory(sourcePath, workspacePath) : undefined
  signal?.throwIfAborted()
  watch?.()
  const files = [], absent = [], texts = Object.create(null), stubs = Object.create(null)
  let total = 0

  async function readDefinition(module, path, before, runtimePath) {
    signal?.throwIfAborted()
    const fileName = basename(path)
    if (!before.isFile()) throw Error(`C++ 节点绑定必须是同目录的常规文件，不能是符号链接：${fileName}`)
    if (before.size > maxFileBytes || total + Number(before.size) > maxTotalBytes)
      throw Error('C++ 节点绑定超过大小限制（单个 512 KiB，总计 2 MiB）')
    const size = Number(before.size)
    total += size
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
      // Validate the open handle and its path before reading any bytes.
      const resolved = await canonicalPath(path)
      if (!sameFile(before, await file.stat({ bigint: true })) || !resolved || !samePath(path, resolved) ||
          !sameFile(before, await fileStat(path))) throw changed(fileName)
      const bytes = Buffer.allocUnsafe(size + 1)
      let offset = 0
      while (offset < bytes.length) {
        signal?.throwIfAborted()
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== size || !sameFile(before, await file.stat({ bigint: true }))) throw changed(fileName)
      let text
      try { text = decoder.decode(bytes.subarray(0, offset)) }
      catch { throw Error(`C++ 节点绑定不是有效的 UTF-8：${fileName}`) }
      files.push({ module, fileName, path, before, runtimePath })
      return text
    } finally { await file.close() }
  }

  for (const name of [...names].sort()) {
    signal?.throwIfAborted()
    const base = projectName.test(name) ? join(project, name.slice(5)) : join(directory, name)
    const runtimePath = `${base}.py`, stubPath = `${base}.pyi`
    const generated = basename(runtimePath), stub = basename(stubPath)
    const [before, stubBefore] = await Promise.all([optionalStat(runtimePath), optionalStat(stubPath)])
    if (requireStub && !stubBefore) throw Error(`找不到原生策略的同目录静态签名 ${stub}，请恢复签名再运行`)
    if (!before && !stubBefore) throw Error(`找不到 C++ 节点绑定 ${generated}（或静态定义 ${stub}），请先构建 C++ 节点`)
    if (before) {
      texts[name] = await readDefinition(name, runtimePath, before)
      if (stubBefore) stubs[name] = await readDefinition(name, stubPath, stubBefore)
      else absent.push(stubPath)
    } else {
      texts[name] = await readDefinition(name, stubPath, stubBefore, runtimePath)
      absent.push(runtimePath)
    }
  }

  const bindings = { directory, project, texts, stubs, files, absent }
  await verifyBindings({ sourcePath, workspacePath, documents, bindings, signal })
  return bindings
}

async function verifyBindings({ sourcePath, workspacePath, documents, bindings, signal }) {
  if (!samePath(bindings.directory, await bindingDirectory(sourcePath, workspacePath)))
    throw Error('源码目录已更新，请重新打开蓝图')
  if (bindings.project && !samePath(bindings.project, await nodeDirectory(sourcePath, workspacePath)))
    throw Error('项目节点目录已更新，请重新打开蓝图')
  await checkDirty(bindings.files, documents)
  for (const { fileName, path, before } of bindings.files) {
    signal?.throwIfAborted()
    const resolved = await canonicalPath(path)
    const stat = await fileStat(path).catch(() => undefined)
    if (!resolved || !samePath(path, resolved) || !stat?.isFile() || !sameFile(before, stat)) throw changed(fileName)
  }
  for (const path of bindings.absent) {
    signal?.throwIfAborted()
    if (await optionalStat(path)) throw changed(path)
  }
}

module.exports = { bindingForDocument, checkBindingCount, projectGraph, readBindings, readProjectNodes,
  validBindingNames, verifyBindings }
