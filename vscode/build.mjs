import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, readFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import starterTemplate from './starter_template.cjs'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
if (process.argv.includes('--package')) {
  // npm run supplies its CLI script on all platforms, including Windows.
  const npm = process.env.npm_execpath
  if (!npm) throw Error('Run npm run package:ide from the repository root')
  execFileSync(process.execPath, [
    npm, 'exec', '--yes', '--package=@vscode/vsce@4.1.1', '--', 'vsce', 'package', '--no-dependencies',
    '--allow-missing-repository',
    '--out', '../efc-studio.vsix'
  ], { stdio: 'inherit' })
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['../test/check_vsix.py'], { stdio: 'inherit' })
} else {
  const starterFiles = starterTemplate.files.map(starterTemplate.assetName)
    .map(file => [file, readFileSync(join('../templates/starter-team', file))])
  // Never ship stale adapters or web chunks left by an earlier build.
  rmSync('out', { recursive: true, force: true })
  for (const [file, bytes] of starterFiles) {
    const target = join(starterTemplate.root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes)
  }
  mkdirSync('out/docs', { recursive: true })
  for (const guide of ['source-runtime', 'skill-training', 'robot-safety', 't2-runtime', 'native-graphs', 'team-project', 'playtest']) {
    copyFileSync(`../docs/${guide}.md`, `out/docs/${guide}.md`)
  }
  cpSync('../dist', 'out/web', { recursive: true, filter: path => path === '../dist' || /[\\/](main\.(css|js)|[^\\/]+\.woff2?)$/.test(path) })
  copyFileSync('inspect_source.py', 'out/inspect_source.py')
  for (const folder of ['jobs', 'lab', 'brain', 'adapters']) {
    cpSync(`../${folder}`, `out/${folder}`, { recursive: true,
      filter: path => (folder !== 'lab' || path === '../lab' || path === '..\\lab' || path.endsWith('.cjs')) &&
        !/(__pycache__|\.pyc$|[\\/]\.DS_Store$)/.test(path) &&
        (!/[\\/]ros2[\\/]/.test(path) || path.endsWith('.py')) })
  }
  for (const file of ['ao.py', 'decision/train.py', 'team/train.py', 'end-to-end/train.py', 'end-to-end/balance.py']) {
    const target = join('out', 'trainers', file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join('..', 'trainers', file), target)
  }
  // Ship installable backend sources, never a local environment or training outputs.
  for (const file of ['pyproject.toml', 'uv.lock', 'LICENSE']) copyFileSync(`../lab/${file}`, `out/lab/${file}`)
  cpSync('../lab/efc_lab', 'out/lab/efc_lab', { recursive: true,
    filter: path => !path.includes('__pycache__') && !path.endsWith('.pyc') })
  // The training panel shares Studio's canvas without applying workbench page rules to its host.
  const training = await build({
    absWorkingDir: process.cwd(), entryPoints: ['../web/TrainingBlueprint.tsx'],
    outfile: 'out/training/training-kit.js', bundle: true, minify: true, jsx: 'automatic',
    metafile: true, loader: { '.svg': 'dataurl' },
    plugins: [{ name: 'scope-studio-theme', setup(builder) {
      builder.onLoad({ filter: /[\\/]web[\\/]style\.css$/ }, ({ path }) => ({
        loader: 'css', contents: '@scope (.training-blueprint) {' +
          readFileSync(path, 'utf8').replace(':root {', ':scope {') + '}',
      }))
    } }],
  })
  const extension = await build({
    absWorkingDir: process.cwd(), entryPoints: ['./extension.cjs'], outfile: 'out/extension.cjs',
    platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'], bundle: true, metafile: true
  })
  copyThirdPartyNotices([
    { base: '..', metadata: JSON.parse(readFileSync('../dist/bundle-metadata.json', 'utf8')) },
    { base: '.', metadata: training.metafile },
    { base: '.', metadata: extension.metafile },
  ])
}

function copyThirdPartyNotices(bundles) {
  const packages = new Map()
  for (const { base, metadata } of bundles) {
    for (const output of Object.values(metadata.outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
        if (!bytesInOutput) continue
        const matches = [...input.replaceAll('\\', '/').matchAll(/node_modules\/(?:@[^/]+\/)?[^/]+/g)]
        const dependency = matches.at(-1)
        if (!dependency) continue
        const root = join(base, input.slice(0, dependency.index + dependency[0].length))
        const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
        packages.set(`${name}@${version}`, { name, version, root })
      }
    }
  }
  mkdirSync('out/licenses', { recursive: true })
  const notices = ['Third-party notices for libraries and fonts bundled in this extension.', '']
  for (const [key, { name, version, root }] of [...packages.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Retain any separate attribution notice alongside the full upstream license text.
    const files = readdirSync(root).filter(file => /^(licen[sc]e|copying|ofl|notice)([._-].*)?$/i.test(file)).sort()
    if (!files.some(file => !/^notice/i.test(file))) throw Error(`Missing license for bundled package ${key}`)
    const prefix = name === 'yaml' ? 'yaml' : `${name.replace(/^@/, '').replaceAll('/', '__')}@${version}`
    const outputs = files.map(file => {
      const target = name === 'yaml' && /^licen[sc]e$/i.test(file) ? 'yaml.txt' : `${prefix}-${file}.txt`
      copyFileSync(join(root, file), join('out/licenses', target))
      return target
    })
    notices.push(`${key}: ${outputs.join(', ')}`)
  }
  writeFileSync('out/licenses/THIRD_PARTY_NOTICES.txt', `${notices.join('\n')}\n`)
}
