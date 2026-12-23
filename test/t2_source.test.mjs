import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import graphLinks from '../vscode/source_graph_links.cjs'
import { discoverPolicies, projectBinding } from '../vscode/t2_policies.cjs'

const studio = fileURLToPath(new URL('..', import.meta.url))
const legacyScope = ['src/brain', 'tools/brain_shadow']
const nativeScope = [...legacyScope, '.brain-studio/graphs.json']
const flatScope = [...legacyScope, 'tools/brain_studio', '.brain-studio/graphs.json']
const compilerFiles = ['native.py', '_definitions.py', '_projection.py', 'parameter.py', 'source.py', 'std.py']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
const { readGraphSource } = graphLinks

function git(root, ...args) {
  return execFileSync('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, ...args
  ], { maxBuffer: 32 * 1024 * 1024 })
}

function fsdecode(raw) {
  try {
    return utf8.decode(raw)
  } catch {
    // Python uses surrogateescape for filename bytes that are not valid UTF-8.
    let value = ''
    for (let offset = 0; offset < raw.length;) {
      const b = raw[offset]
      const width = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
      try {
        value += utf8.decode(raw.subarray(offset, offset + width))
        offset += width
      } catch {
        value += String.fromCharCode(0xdc00 + b)
        offset++
      }
    }
    return value
  }
}

function codePointOrder(a, b) {
  const left = [...a], right = [...b]
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = left[i].codePointAt(0) - right[i].codePointAt(0)
    if (diff) return diff
  }
  return left.length - right.length
}

function pythonJsonString(value) {
  return JSON.stringify(value).replace(/[\x7f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export async function candidateState(root, sourceScope = nativeScope) {
  // Git may run a configured clean/process filter while establishing dirtiness.
  // Fail closed instead of running an executable selected by the candidate.
  const config = git(root, 'config', '--null', '--name-only', '--list').toString('utf8').split('\0')
  assert.ok(!config.some(key => /^filter\..+\.(?:clean|process)$/i.test(key)),
    'Cannot verify T2 sources with external Git clean/process filters configured')
  const candidate_head = git(root, 'rev-parse', 'HEAD').toString('ascii').trim()
  const candidate_dirty = git(root, 'status', '--porcelain', '--untracked-files=normal', '--', ...sourceScope).length !== 0
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...sourceScope)
  const prefix = Buffer.from(await realpath(root) + sep)
  const domainScope = sourceScope.includes('.brain-studio/graphs.json') && !sourceScope.includes('tools/brain_studio')
  const hashes = new Map()
  for (let start = 0, end; (end = files.indexOf(0, start)) !== -1; start = end + 1) {
    if (start === end) continue
    const name = files.subarray(start, end)
    const path = Buffer.concat([prefix, name])
    let canonical, info
    try {
      canonical = await realpath(path, { encoding: 'buffer' })
      assert.ok(canonical.subarray(0, prefix.length).equals(prefix), `candidate path leaves checkout: ${fsdecode(name)}`)
      if (domainScope)
        assert.ok(canonical.equals(path), `candidate path uses a symbolic link: ${fsdecode(name)}`)
      info = await stat(canonical)
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) continue
      throw error
    }
    if (info.isFile()) hashes.set(fsdecode(name), digest(await readFile(canonical)))
  }
  // Match json.dumps(hashes, sort_keys=True), including ASCII escaping and spaces.
  const keys = [...hashes.keys()].sort(codePointOrder)
  const serialized = `{${keys.map(key => `${pythonJsonString(key)}: "${hashes.get(key)}"`).join(', ')}}`
  return { candidate_head, candidate_dirty, candidate_source_sha256: digest(serialized) }
}

async function verifyEvidence(summary, upstream, evidence, sdk = studio) {
  const native = await discoverPolicies(upstream)
  const scope = native?.layout === 'domain' ? nativeScope : native ? flatScope : legacyScope
  if (native) {
    assert.deepEqual(summary.candidate_source_scope, scope, 'native graph checkout requires full source scope')
    const hashes = summary.candidate_generated_graph_sha256
    assert.ok(hashes && typeof hashes === 'object' && !Array.isArray(hashes), 'missing generated graph hashes')
    assert.deepEqual(Object.keys(hashes).sort(), native.policies.map(({ name }) => `${name}.h`).sort(),
      'expected the exact set of generated graph headers')
    const compiler = digest(Buffer.concat(await Promise.all(compilerFiles.map(name => readFile(join(sdk, 'brain', name))))))
    const sources = await Promise.all(native.policies.map(({ source }) => readGraphSource(upstream, source)))
    let imports = native.policies.map(({ stub, binding }) => stub ? [binding] : [])
    if (native.layout === 'domain') {
      const python = process.platform === 'win32' ? 'python' : 'python3'
      const script = `import ast, json, sys
sys.path.insert(0, sys.argv[1])
from brain.source import binding_names
sources = json.load(sys.stdin)
for source in sources:
    ast.parse(source)
print(json.dumps([binding_names(source) for source in sources]))
`
      const inputs = JSON.stringify(sources.map(file => file.text))
      const names = JSON.parse(execFileSync(python, ['-I', '-B', '-S', '-c', script, studio], { input: inputs }))
      if (native.projectStubs) {
        for (const name of new Set(names.flat())) {
          assert.match(name, /^node\.[A-Za-z]\w*_nodes$/, 'expected project node import')
          assert.ok(native.projectStubs.includes(`src/brain/src/node/${name.slice(5)}.pyi`),
            `missing project node signature ${name}`)
        }
        imports = names
      } else {
        assert.deepEqual(names, imports, 'native graph sources require their exact sibling node signatures')
      }
    }
    for (const [index, { name, binding, stub }] of native.policies.entries()) {
      const archive = await readGraphSource(evidence, `generated/${name}.h`)
      assert.equal(digest(archive.bytes), hashes[`${name}.h`], `${name}: generated header digest differs`)
      const source = digest(sources[index].text)
      const files = await Promise.all(imports[index].map(module => readGraphSource(upstream,
        binding === projectBinding ? `src/brain/src/node/${module.slice(5)}.pyi` : stub)))
      const signatures = files.map((file, i) => [imports[index][i], digest(file.text)])
      const catalog = signatures.length > 1
        ? digest(signatures.map(([module, hash]) => `${module}\0${hash}\n`).join(''))
        : signatures[0]?.[1] ?? 'none'
      const lines = archive.text.split(/\r?\n/)
      const markers = [`// source-sha256: ${source}`, `// compiler-sha256: ${compiler}`]
      const signatureLines = signatures.map(([module, hash]) => `// ${module}-sha256: ${hash}`)
      markers.push(...signatureLines)
      if (native.layout === 'domain') {
        markers.push(`inline constexpr char policy_identity[] = "brain-policy-v1:${source}:${catalog}:${compiler}:native";`)
        assert.deepEqual(lines.filter(line => /^\/\/ (?:node\.\w+|\w+_nodes)-sha256:/.test(line)),
          signatureLines, `${name}: missing or stale node signature`)
      }
      for (const expected of markers) {
        assert.equal(lines.filter(line => line === expected).length, 1, `${name}: missing or stale ${expected}`)
      }
      await Promise.all([archive.verify(), ...files.map(file => file.verify())])
    }
    await Promise.all(sources.map(file => file.verify()))
  } else {
    assert.ok(summary.candidate_source_scope === undefined ||
      JSON.stringify(summary.candidate_source_scope) === JSON.stringify(legacyScope), 'legacy scope is invalid')
    assert.equal(summary.candidate_generated_graph_sha256, undefined, 'legacy checkout cannot verify native graphs')
  }
  return candidateState(upstream, scope)
}

function verifyCandidate(summary, actual, allowDirty = false, expectedBaseline) {
  const label = `baseline=${summary.baseline}, candidate=${summary.candidate_head}, dirty=${summary.candidate_dirty}`
  assert.match(summary.baseline, /^[a-f0-9]{40}$/, 'summary must record the full baseline SHA')
  if (expectedBaseline !== undefined) {
    assert.match(expectedBaseline, /^[a-f0-9]{7,40}$/i, 'T2_EXPECT_BASELINE must be a 7-40 digit Git SHA')
    assert.ok(summary.baseline.startsWith(expectedBaseline.toLowerCase()),
      `${label}: expected baseline ${expectedBaseline}`)
  }
  for (const key of ['candidate_head', 'candidate_dirty', 'candidate_source_sha256']) {
    assert.equal(summary[key], actual[key], `${label}: ${key} differs from T2_ROOT`)
  }
  assert.ok(!actual.candidate_dirty || allowDirty, `${label}: dirty candidate requires T2_ALLOW_DIRTY_CANDIDATE=1`)
  return label
}

const pythonCandidateState = `
from hashlib import sha256
import json, os, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
def git(*args):
    return subprocess.check_output(["git", *args], cwd=root)
scope = ("--", *json.loads(sys.argv[2]))
files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", *scope)
hashes = {}
for raw in files.split(b"\\0"):
    name = os.fsdecode(raw)
    if name and (root / name).is_file():
        hashes[name] = sha256((root / name).read_bytes()).hexdigest()
print(json.dumps({
    "candidate_head": git("rev-parse", "HEAD").decode().strip(),
    "candidate_dirty": bool(git("status", "--porcelain", "--untracked-files=normal", *scope)),
    "candidate_source_sha256": sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
}))
`

test('candidate state matches Python and refuses stale dirty or wrong-baseline evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'brain-studio-t2-candidate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  git(root, 'init', '--quiet')
  const brain = join(root, 'src', 'brain')
  const shadow = join(root, 'tools', 'brain_shadow')
  await mkdir(brain, { recursive: true })
  await mkdir(shadow, { recursive: true })
  await writeFile(join(root, '.gitignore'), '*.ignored\n')
  const tracked = join(brain, 'tracked.txt')
  const removed = join(shadow, 'remove.txt')
  await writeFile(tracked, 'tracked\n')
  await writeFile(removed, 'will delete\n')
  git(root, 'add', '.')
  git(root, '-c', 'user.name=Studio test', '-c', 'user.email=studio@example.invalid', 'commit', '--quiet', '-m', 'fixture')
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const verifyPython = async () => {
    const node = await candidateState(root, legacyScope)
    const reference = execFileSync(python, ['-I', '-B', '-c', pythonCandidateState, root, JSON.stringify(legacyScope)], { encoding: 'utf8' })
    assert.deepEqual(node, JSON.parse(reference))
    return node
  }
  const clean = await verifyPython()
  assert.equal(clean.candidate_dirty, false)

  await writeFile(join(brain, 'excluded.ignored'), 'not part of candidate')
  await writeFile(join(root, 'outside-scope.txt'), 'not part of candidate either')
  assert.deepEqual(await verifyPython(), clean)

  git(root, 'config', 'status.showUntrackedFiles', 'no')
  await writeFile(join(brain, 'new.py'), 'new graph\n')
  assert.equal((await verifyPython()).candidate_dirty, true)

  await writeFile(tracked, 'working-tree bytes\n')
  await rm(removed)
  await writeFile(join(shadow, 'new\nsource.txt'), 'unignored\n')
  await writeFile(join(shadow, 'sort-\u{1f680}'), 'astral\n')
  await writeFile(join(shadow, 'sort-\ue000'), 'BMP\n')
  if (process.platform !== 'win32') {
    await symlink(tracked, join(shadow, 'working-link'))
    await symlink(removed, join(shadow, 'broken-link'))
  }
  if (process.platform === 'linux') {
    await writeFile(Buffer.concat([Buffer.from(`${shadow}/invalid-`), Buffer.from([0xc3, 0x81, 0xff])]), 'bytes\n')
  }
  const dirty = await verifyPython()
  assert.equal(dirty.candidate_head, clean.candidate_head)
  assert.equal(dirty.candidate_dirty, true)
  assert.notEqual(dirty.candidate_source_sha256, clean.candidate_source_sha256)

  const baseline = 'a'.repeat(40)
  const otherBaseline = 'b'.repeat(40)
  const report = { baseline, ...dirty }
  assert.match(verifyCandidate(report, dirty, true, 'aaaaaaa'), /dirty=true$/)
  assert.throws(() => verifyCandidate(report, dirty), /requires T2_ALLOW_DIRTY_CANDIDATE=1/)
  assert.throws(() => verifyCandidate(report, dirty, true, 'bbbbbbb'), /expected baseline bbbbbbb/)
  assert.throws(() => verifyCandidate({ ...report, baseline: otherBaseline }, dirty, true, 'aaaaaaa'),
    /expected baseline aaaaaaa/)
  assert.throws(() => verifyCandidate({ ...report, candidate_head: baseline }, dirty, true), /candidate_head differs/)
  assert.throws(() => verifyCandidate({ ...report, candidate_dirty: false }, dirty, true), /candidate_dirty differs/)
  await writeFile(tracked, 'edited again without changing HEAD or dirty status\n')
  const newer = await verifyPython()
  assert.throws(() => verifyCandidate(report, newer, true), /candidate_source_sha256 differs/)
})

test('legacy native evidence keeps its historical scope and shared catalog checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'brain-studio-t2-native-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const upstream = join(root, 't2'), evidence = join(root, 'report'), sdk = join(root, 'sdk')
  await mkdir(upstream)
  git(upstream, 'init', '--quiet')
  const put = async (path, value) => {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, value)
  }
  await put(join(upstream, 'src/brain/cmake/policy_graphs.cmake'), 'compiler wiring')
  await put(join(upstream, 'tools/brain_shadow/compare.py'), 'comparator')
  await put(join(upstream, '.brain-studio/graphs.json'), '{}')
  const sourceDir = join(upstream, 'tools/brain_studio/source')
  const graphNames = ['chase', 'leaves', 'receiver', 'striker']
  await put(join(sourceDir, 't2_nodes.pyi'), 'node signatures\n')
  for (const name of graphNames) await put(join(sourceDir, `${name}.py`), `${name} graph\n`)
  for (const name of compilerFiles) await put(join(sdk, 'brain', name), `${name} compiler\n`)
  git(upstream, 'add', '.')
  git(upstream, '-c', 'user.name=Studio test', '-c', 'user.email=studio@example.invalid', 'commit', '--quiet', '-m', 'fixture')
  const compiler = digest(Buffer.concat(await Promise.all(compilerFiles.map(name => readFile(join(sdk, 'brain', name))))))
  const catalog = digest(await readFile(join(sourceDir, 't2_nodes.pyi')))
  const hashes = {}
  for (const name of graphNames) {
    const source = digest(await readFile(join(sourceDir, `${name}.py`)))
    const header = `// source-sha256: ${source}\n// compiler-sha256: ${compiler}\n// t2_nodes-sha256: ${catalog}\n`
    await put(join(evidence, 'generated', `${name}.h`), header)
    hashes[`${name}.h`] = digest(header)
  }
  const state = await candidateState(upstream, flatScope)
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const reference = execFileSync(python, ['-I', '-B', '-c', pythonCandidateState, upstream, JSON.stringify(flatScope)], { encoding: 'utf8' })
  assert.deepEqual(state, JSON.parse(reference))
  const report = { candidate_source_scope: flatScope, candidate_generated_graph_sha256: hashes }
  assert.deepEqual(await verifyEvidence(report, upstream, evidence, sdk), state)
  await assert.rejects(verifyEvidence({ ...report, candidate_source_scope: undefined }, upstream, evidence, sdk), /full source scope/)
  await assert.rejects(verifyEvidence({ ...report, candidate_source_scope: legacyScope }, upstream, evidence, sdk), /full source scope/)
  await assert.rejects(verifyEvidence({ ...report, candidate_generated_graph_sha256: undefined }, upstream, evidence, sdk), /missing generated/)
  const missing = { ...hashes }; delete missing['chase.h']
  await assert.rejects(verifyEvidence({ ...report, candidate_generated_graph_sha256: missing }, upstream, evidence, sdk), /exact set/)
  const headerPath = join(evidence, 'generated/chase.h')
  const header = await readFile(headerPath)
  await writeFile(headerPath, Buffer.concat([header, Buffer.from('tampered')]))
  await assert.rejects(verifyEvidence(report, upstream, evidence, sdk), /header digest differs/)
  await writeFile(headerPath, header)
  for (const path of [join(sourceDir, 'receiver.py'), join(sourceDir, 't2_nodes.pyi'), join(sdk, 'brain/native.py')]) {
    const original = await readFile(path)
    await writeFile(path, 'changed')
    await assert.rejects(verifyEvidence(report, upstream, evidence, sdk), /missing or stale/)
    await writeFile(path, original)
  }
  await rm(join(upstream, 'src/brain/cmake/policy_graphs.cmake'))
  await assert.rejects(verifyEvidence(report, upstream, evidence, sdk), /legacy scope is invalid/)
  const legacy = { candidate_source_scope: legacyScope }
  assert.deepEqual(await verifyEvidence(legacy, upstream, evidence, sdk), await candidateState(upstream, legacyScope))
  delete legacy.candidate_source_scope
  assert.deepEqual(await verifyEvidence(legacy, upstream, evidence, sdk), await candidateState(upstream, legacyScope))
})

test('domain evidence requires all current graph headers and authenticates local or absent signatures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'brain-studio-t2-domains-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const upstream = join(root, 't2'), evidence = join(root, 'report'), sdk = join(root, 'sdk')
  await mkdir(upstream)
  git(upstream, 'init', '--quiet')
  const put = async (path, value) => {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, value)
  }
  await put(join(upstream, 'src/brain/cmake/policy_graphs.cmake'), 'compiler wiring')
  await put(join(upstream, 'tools/brain_shadow/compare.py'), 'comparator')
  await put(join(upstream, '.brain-studio/graphs.json'), '{}')
  const receive = join(upstream, 'src/brain/src/strategy/pass/receiver.py')
  const stub = join(receive, '../receiver_nodes.pyi')
  const pure = join(upstream, 'src/brain/src/team/internals/assist.py')
  await put(receive, 'from receiver_nodes import score\n')
  await put(stub, 'receiver signatures\n')
  await put(pure, 'pass\n')
  await put(join(receive, '../unrelated_nodes.pyi'), 'not a binding for this graph')
  await put(join(receive, '../receiver_nodes.py'), 'generated bind, not a graph')
  for (const name of compilerFiles) await put(join(sdk, 'brain', name), `${name} compiler\n`)
  git(upstream, 'add', '.')
  git(upstream, '-c', 'user.name=Studio test', '-c', 'user.email=studio@example.invalid', 'commit', '--quiet', '-m', 'fixture')
  const compiler = digest(Buffer.concat(await Promise.all(compilerFiles.map(name => readFile(join(sdk, 'brain', name))))))
  const hashes = {}
  for (const [name, path, signature] of [['receiver', receive, stub], ['assist', pure]]) {
    const source = digest(await readFile(path))
    const catalog = signature ? digest(await readFile(signature)) : 'none'
    const header = `// source-sha256: ${source}\n// compiler-sha256: ${compiler}\n` +
      (signature ? `// ${name}_nodes-sha256: ${catalog}\n` : '') +
      `inline constexpr char policy_identity[] = "brain-policy-v1:${source}:${catalog}:${compiler}:native";\n`
    await put(join(evidence, 'generated', `${name}.h`), header)
    hashes[`${name}.h`] = digest(header)
  }
  const state = await candidateState(upstream)
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const reference = execFileSync(python, ['-I', '-B', '-c', pythonCandidateState, upstream, JSON.stringify(nativeScope)], { encoding: 'utf8' })
  assert.deepEqual(state, JSON.parse(reference))
  const report = { candidate_source_scope: nativeScope, candidate_generated_graph_sha256: hashes }
  assert.deepEqual(await verifyEvidence(report, upstream, evidence, sdk), state)
  await assert.rejects(verifyEvidence({ ...report, candidate_source_scope: flatScope }, upstream, evidence, sdk), /full source scope/)
  const signature = await readFile(stub)
  await rm(stub)
  await assert.rejects(verifyEvidence(report, upstream, evidence, sdk), /exact sibling node signatures/)
  await writeFile(stub, signature)
  const pureText = await readFile(pure)
  await rm(pure)
  await assert.rejects(verifyEvidence(report, upstream, evidence, sdk), /exact set/)
  await writeFile(pure, pureText)
  const path = join(evidence, 'generated/assist.h')
  const wrong = (await readFile(path, 'utf8')).replace(':none:', `:${digest(signature)}:`)
  await writeFile(path, wrong)
  await assert.rejects(verifyEvidence({ ...report, candidate_generated_graph_sha256: { ...hashes, 'assist.h': digest(wrong) } },
    upstream, evidence, sdk), /missing or stale.*:none:/)
})

test('shared graph evidence authenticates every imported library, not unused project suggestions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'brain-studio-t2-layers-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'src/brain/src'), evidence = join(root, 'report')
  for (const dir of ['graph', 'node', '../cmake']) await mkdir(join(source, dir), { recursive: true })
  await mkdir(join(evidence, 'generated'), { recursive: true })
  const graph = 'from node.shot_nodes import shoot\nfrom node.ball_nodes import known\n'
  await writeFile(join(source, 'graph/play.py'), graph)
  await writeFile(join(source, '../cmake/policy_graphs.cmake'), 'wired')
  const signatures = [['ball_nodes', 'ball'], ['shot_nodes', 'shot']]
  for (const [name, text] of [...signatures, ['unused_nodes', 'unused']])
    await writeFile(join(source, `node/${name}.pyi`), text)
  git(root, 'init', '--quiet')
  git(root, 'add', 'src')
  git(root, '-c', 'user.name=Studio test', '-c', 'user.email=studio@example.invalid', 'commit', '--quiet', '-m', 'fixture')
  const compiler = digest(Buffer.concat(await Promise.all(compilerFiles.map(name => readFile(join(studio, 'brain', name))))))
  const catalog = digest(signatures.map(([name, text]) => `node.${name}\0${digest(text)}\n`).join(''))
  const markers = signatures.map(([name, text]) => `// node.${name}-sha256: ${digest(text)}\n`)
  const body = `// source-sha256: ${digest(graph)}\n// compiler-sha256: ${compiler}\n${markers.join('')}` +
    `inline constexpr char policy_identity[] = "brain-policy-v1:${digest(graph)}:${catalog}:${compiler}:native";\n`
  const check = async header => {
    await writeFile(join(evidence, 'generated/play.h'), header)
    return verifyEvidence({ candidate_source_scope: nativeScope, candidate_generated_graph_sha256: {
      'play.h': digest(header)
    } }, root, evidence)
  }
  assert.deepEqual(await check(body), await candidateState(root))
  await assert.rejects(check(body.replace(markers[1], '')), /missing or stale node signature/)
  await assert.rejects(check(body + markers[0]), /missing or stale node signature/)
  await assert.rejects(check(body.replace(catalog, digest('ball'))), /missing or stale/)
  await writeFile(join(source, 'node/ball_nodes.pyi'), 'changed')
  await assert.rejects(check(body), /missing or stale node signature/)
  await rm(join(source, 'node/shot_nodes.pyi'))
  await assert.rejects(check(body), /missing project node signature/)
})
