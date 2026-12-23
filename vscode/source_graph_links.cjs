const { constants } = require('node:fs')
const { createHash } = require('node:crypto')
const { open, realpath, stat } = require('node:fs/promises')
const { isAbsolute, join, relative, sep } = require('node:path')

const registry = '.brain-studio/graphs.json'
const decoder = new TextDecoder('utf-8', { fatal: true })
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR'

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function readWorkspaceFile(workspacePath, source, limit, optional = false) {
  const root = await realpath(workspacePath)
  const requested = join(workspacePath, source)
  const path = join(root, source)
  if (isAbsolute(source) || !inside(root, path)) throw Error('源码路径必须位于当前工作区内')
  if (relative(path, await realpath(requested).catch(error => {
    if (optional && missing(error)) return path
    throw Error(`找不到文件：${source}`)
  })) !== '') throw Error(`蓝图导航文件必须位于当前工作区内，不能通过符号链接：${source}`)
  const before = await stat(path, { bigint: true }).catch(error => {
    if (optional && missing(error)) return undefined
    throw Error(`无法读取文件：${source}`)
  })
  if (!before) return
  if (!before.isFile() || before.size > limit) throw Error(`蓝图导航文件类型无效或超过大小限制：${source}`)

  const verify = async () => {
    if (await realpath(requested).catch(() => '') !== path ||
        !sameFile(before, await stat(path, { bigint: true }).catch(() => ({}))))
      throw Error(`蓝图导航文件已变化：${source}，请重试`)
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  let text, bytes
  try {
    await verify()
    if (!sameFile(before, await file.stat({ bigint: true }))) throw Error(`蓝图导航文件已变化：${source}`)
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== Number(before.size) || !sameFile(before, await file.stat({ bigint: true })))
      throw Error(`蓝图导航文件已变化：${source}`)
    bytes = buffer.subarray(0, offset)
    try { text = decoder.decode(bytes) }
    catch { throw Error(`蓝图导航文件不是有效 UTF-8：${source}`) }
  } finally { await file.close() }
  return { text, bytes, path: requested, canonical: path, verify }
}

const record = value => value && typeof value === 'object' && !Array.isArray(value)
const relativePython = value => typeof value === 'string' && value.length <= 1024 &&
  /\.py$/i.test(value) && !/[:\\\0]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..')

async function loadGraphLinks(workspacePath, xmlPath) {
  const file = await readWorkspaceFile(workspacePath, registry, 128 * 1024, true)
  if (!file) return
  const [root, xml] = await Promise.all([realpath(workspacePath), realpath(xmlPath)])
  if (!inside(root, xml)) throw Error('XML 源码位于当前工作区之外')
  let data
  try { data = JSON.parse(file.text) }
  catch { throw Error(`${registry} 不是有效的 JSON`) }
  if (data?.version !== 1 || !record(data.bindings)) throw Error(`${registry} 的蓝图绑定格式无效`)
  const bindings = new Map()
  for (const [tag, binding] of Object.entries(data.bindings)) {
    if (!record(binding) || !relativePython(binding.source) ||
        typeof binding.graph !== 'string' || !/^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(binding.graph))
      throw Error(`${registry} 的 ${tag} 绑定必须指定工作区相对 .py 路径和 Python 蓝图名`)
    bindings.set(tag, { source: binding.source, graph: binding.graph })
  }
  return { bindings, version: createHash('sha256').update(file.text).digest('hex'), verify: file.verify }
}

module.exports = {
  loadGraphLinks,
  readGraphSource: (workspacePath, source, optional = false) => readWorkspaceFile(workspacePath, source, 2_000_000, optional)
}
