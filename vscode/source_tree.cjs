const { constants } = require('node:fs')
const { open, realpath, stat } = require('node:fs/promises')
const { basename, dirname, isAbsolute, relative, resolve, sep } = require('node:path')

const MAX_FILES = 48
const MAX_FILE_BYTES = 2_000_000
const MAX_TOTAL_BYTES = 4_000_000

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function checkInclude(path) {
  if (typeof path !== 'string' || path.length > 1024 || !/\.xml$/i.test(path) ||
      isAbsolute(path) || /[:\\\0]/.test(path) || path.split('/').includes('..'))
    throw Error('外部子树仅支持源码目录内的相对 XML 路径')
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

async function findSubtree({ sourcePath, workspacePath, includes, name, index, openDocuments = [], signal }) {
  if (!Array.isArray(includes) || !includes.length) throw Error(`没有直接引用的 XML 可以定位子树 ${name}`)
  if (includes.length > MAX_FILES) throw Error(`外部子树引用超过 ${MAX_FILES} 个`)
  includes.forEach(checkInclude)
  const workspace = await realpath(workspacePath)
  const root = await realpath(dirname(sourcePath))
  if (!inside(workspace, root)) throw Error('源码目录位于当前工作区之外')
  const buffers = new Map()
  for (const item of openDocuments) {
    if (item.isClosed || !/\.xml$/i.test(item.uri.fsPath)) continue
    const path = await realpath(item.uri.fsPath).catch(() => undefined)
    if (!path) continue
    if (buffers.has(path)) buffers.set(path, null)
    else buffers.set(path, item)
  }
  const candidates = [], seen = new Set()
  let total = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })

  for (const link of includes) {
    if (signal?.aborted) throw Error('源码蓝图已关闭')
    const requested = resolve(root, link)
    const filePath = await realpath(requested).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    if (!filePath) continue
    if (!inside(root, filePath)) throw Error(`XML 引用指向源码目录之外：${link}`)
    if (!/\.xml$/i.test(filePath)) throw Error(`外部子树目标必须是 XML 文件：${link}`)
    // Every link, even a duplicate, must keep the same base for nested includes.
    const base = await realpath(dirname(requested))
    if (base !== dirname(filePath))
      throw Error(`跨目录别名会改变子树的相对引用：${link}，请通过原路径打开`)
    if (seen.has(filePath)) continue
    seen.add(filePath)
    const before = await stat(filePath)
    if (!before.isFile()) throw Error(`外部子树引用不是普通 XML 文件：${link}`)

    const doc = buffers.get(filePath)
    if (doc === null) throw Error(`引用文件已通过多个路径打开：${link}，请先关闭重复的编辑器`)
    if (doc && await realpath(dirname(doc.uri.fsPath)) !== base)
      throw Error(`跨目录别名会改变子树的相对引用：${link}，请通过原路径打开`)
    const content = doc?.getText(), version = doc?.version
    const size = content === undefined ? before.size : Buffer.byteLength(content)
    if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES)
      throw Error('外部 XML 超过大小限制（单个 2 MB，总计 4 MB）')
    total += size

    let text = content
    if (text === undefined) {
      const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
      try {
        if (!sameFile(before, await file.stat()) || await realpath(requested) !== filePath)
          throw Error(`引用文件已变化：${link}`)
        const buffer = Buffer.allocUnsafe(size + 1)
        let read = 0
        while (read < buffer.length) {
          const { bytesRead } = await file.read(buffer, read, buffer.length - read, read)
          if (!bytesRead) break
          read += bytesRead
        }
        if (read !== size || !sameFile(before, await file.stat()))
          throw Error(`引用文件已变化：${link}`)
        try { text = decoder.decode(buffer.subarray(0, read)) }
        catch { throw Error(`引用的 XML 不是有效 UTF-8：${link}`) }
      } finally { await file.close() }
    }
    candidates.push({ requested, filePath, text, before, doc, version })
  }

  if (!candidates.length) throw Error(`找不到子树 ${name}：引用的 XML 文件均不存在`)
  const result = await index({ mode: 'tree_index', name, candidates: candidates.map(candidate => candidate.text) })
  if (result.indexError) {
    const { index, message } = result.indexError
    throw Error(`无法解析引用的 XML ${basename(candidates[index]?.filePath || '')}：${message}`)
  }
  if (!result.matches.length) throw Error(`在直接引用的 XML 中找不到子树 ${name}`)
  if (result.matches.length > 1) throw Error(`子树 ${name} 在多个引用的 XML 中定义，无法确定目标`)
  for (const candidate of candidates) {
    const { requested, filePath, before, doc, version, text } = candidate
    if (await realpath(requested).catch(() => undefined) !== filePath ||
        (doc && await realpath(doc.uri.fsPath).catch(() => undefined) !== filePath) ||
        (doc ? doc.isClosed || doc.version !== version || doc.getText() !== text :
          !sameFile(before, await stat(filePath).catch(() => ({})))))
      throw Error(`引用文件已变化：${basename(filePath)}，请重试`)
  }
  const selected = candidates[result.matches[0]]
  return selected.doc?.uri.fsPath || selected.filePath
}

module.exports = { findSubtree }
