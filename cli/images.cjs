const { createHash, randomUUID } = require('node:crypto')
const { constants } = require('node:fs')
const { lstat, mkdtemp, open, rm, stat, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { basename, join, posix } = require('node:path')

const platforms = Object.freeze(['linux/arm64', 'linux/amd64'])
const generatedFile = '<generated Dockerfile>'
const temporaryTag = '<temporary image tag>'
const maxIgnore = 256 * 1024
const maxInspect = 64 * 1024
const defaults = [
  '.git', '.env', '.env.*', '.venv', 'runs', 'secrets', '.secrets', '.ssh',
  '.aws', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '*.pem', '*.key',
  '*.p12', '*.pfx', 'id_rsa*', 'id_ed25519*', 'node_modules', '__pycache__',
  '.efc-image-*',
]
const baseReference = /^(?:(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?\/)?(?:[a-z0-9]+(?:[._-]+[a-z0-9]+)*\/)*[a-z0-9]+(?:[._-]+[a-z0-9]+)*)(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/
const noble = /^(?:(?:docker\.io\/)?library\/)?ubuntu:24\.04(?:@sha256:[0-9a-f]{64})?$/
const pathSegment = /^[a-zA-Z0-9_.-]+$/

function readImage(value, object, localPath) {
  const input = object(value, 'image', ['base', 'platform', 'dependencies', 'entrypoint', 'dockerfile'])
  const custom = Object.hasOwn(input, 'dockerfile')
  if (custom && ('base' in input || 'dependencies' in input))
    throw Error('image.dockerfile replaces image.base and image.dependencies')
  if (!custom && (typeof input.base !== 'string' || input.base.length > 255 || !baseReference.test(input.base)))
    throw Error('image.base must be a container image reference, e.g. ubuntu:24.04')
  if (!platforms.includes(input.platform))
    throw Error(`image.platform must be ${platforms.join(' or ')}`)
  const dockerfile = custom ? localPath(input.dockerfile, 'image.dockerfile') : undefined
  const { entrypoint, dependencies = [], base, platform } = input
  const absolute = typeof entrypoint === 'string' && entrypoint.startsWith('/')
  const parts = typeof entrypoint === 'string' ? entrypoint.replace(/^\.?\//, '').split('/') : []
  if (!parts.length || (absolute && !custom) || parts.some(part =>
    part === '.' || part === '..' || !pathSegment.test(part)))
    throw Error(`image.entrypoint must be ${custom ? 'an absolute image path or ' : ''}a project-relative executable path`)
  if (!Array.isArray(dependencies) || dependencies.some(dependency => dependency !== 'ros2-jazzy'))
    throw Error('image.dependencies must be a list; the supported dependency is ros2-jazzy')
  if (dependencies.length && !noble.test(base))
    throw Error('image.dependencies: ros2-jazzy requires the ubuntu:24.04 base')
  return { base, platform, dependencies: [...new Set(dependencies)], entrypoint, dockerfile }
}

const aptSource = 'ros2-apt-source_1.3.0.noble_all.deb'
const rosJazzy = [
  'ENV LANG=C.UTF-8',
  'RUN apt-get update \\',
  '    && apt-get install -y --no-install-recommends ca-certificates curl \\',
  `    && curl -fsSL --retry 3 https://github.com/ros-infrastructure/ros-apt-source/releases/download/1.3.0/${aptSource} -o /tmp/${aptSource} \\`,
  `    && printf '%s  %s\\n' f31d84adf5054c7d60ded0e82c0f776a77ea33af53d08f40b9ad7c94cca55296 /tmp/${aptSource} | sha256sum -c - \\`,
  `    && apt-get install -y --no-install-recommends /tmp/${aptSource} \\`,
  '    && apt-get update \\',
  '    && apt-get install -y --no-install-recommends ros-jazzy-ros-base \\',
  `    && rm -rf /var/lib/apt/lists/* /tmp/${aptSource}`,
]

function dockerfileText({ base, dependencies }, source, entrypoint) {
  return [
    'FROM ' + base,
    ...(dependencies.includes('ros2-jazzy') ? rosJazzy : []),
    'WORKDIR /app',
    'COPY . .',
    `COPY --chmod=0755 ${JSON.stringify([source, entrypoint])}`,
    `ENTRYPOINT ${JSON.stringify([entrypoint])}`,
    '',
  ].join('\n')
}

const format = '{"os":{{json .Os}},"architecture":{{json .Architecture}},' +
  '"entrypoint":{{json .Config.Entrypoint}},"workingDir":{{json .Config.WorkingDir}}}'

async function prepareImageTask(project, platform, projectPath) {
  const { image: imageSpec } = project
  const source = imageSpec.entrypoint.replace(/^\.\//, '')
  const entrypoint = source.startsWith('/') ? source : `/app/${source}`
  const rawName = project.name ?? basename(project.root)
  let name = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80).replace(/^-+|-+$/g, '')
  if (!name || /[^\x00-\x7F]/.test(rawName))
    name = `${name || 'team'}-${createHash('sha256').update(rawName).digest('hex').slice(0, 10)}`
  const tag = `efc/${name}:${platform.replace('/', '-')}`
  let file = generatedFile, dockerfile
  if (imageSpec.dockerfile !== undefined) {
    file = await projectPath(project, imageSpec.dockerfile).catch(error => {
      if (error.code === 'ENOENT') throw Error(`image.dockerfile does not exist: ${imageSpec.dockerfile}`)
      throw error
    })
    if (!(await stat(file)).isFile()) throw Error('image.dockerfile is not a regular file')
  } else {
    const path = await projectPath(project, source).catch(error => {
      if (error.code === 'ENOENT') throw Error(`image.entrypoint does not exist: ${imageSpec.entrypoint}`)
      throw error
    })
    if (!(await stat(path)).isFile()) throw Error('image.entrypoint is not a regular file')
    dockerfile = dockerfileText(imageSpec, source, entrypoint)
  }
  return {
    cwd: project.root,
    argv: ['docker', 'buildx', 'build', '--load', '--platform', platform, '--tag', temporaryTag, '--file', file, '.'],
    ...(dockerfile ? { dockerfile } : {}),
    image: { tag, platform, entrypoint },
    verifyArgv: ['docker', 'image', 'inspect', '--format', format, temporaryTag],
    tagArgv: ['docker', 'image', 'tag', temporaryTag, tag],
    cleanupArgv: ['docker', 'image', 'rm', temporaryTag],
  }
}

async function defaultIgnore(cwd) {
  let handle, text = ''
  try {
    const file = join(cwd, '.dockerignore')
    const link = await lstat(file)
    if (!link.isFile()) throw Error('.dockerignore must be a regular file, without symlinks')
    handle = await open(file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await handle.stat()
    if (info.dev !== link.dev || info.ino !== link.ino) throw Error('.dockerignore changed while preparing the build')
    if (!info.isFile() || info.size > maxIgnore) throw Error('.dockerignore must be a regular file up to 256 KiB')
    const buffer = Buffer.alloc(maxIgnore + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > maxIgnore) throw Error('.dockerignore must be at most 256 KiB')
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally {
    await handle?.close()
  }
  return [text, '', '# EFC Studio mandatory exclusions', ...defaults.map(pattern => `**/${pattern}`), ''].join('\n')
}

function imageMetadata(output, image) {
  let data
  try { data = JSON.parse(output) }
  catch { throw Error(`Docker returned invalid image metadata for ${image.tag}`) }
  const actualPlatform = `${data?.os}/${data?.architecture}`
  if (actualPlatform !== image.platform)
    throw Error(`Image ${image.tag} has platform ${actualPlatform}; expected ${image.platform}`)
  const entry = Array.isArray(data.entrypoint) ? data.entrypoint[0] : undefined
  const resolved = typeof entry === 'string' && (entry.startsWith('/') ? posix.normalize(entry) :
    entry.includes('/') && typeof data.workingDir === 'string' && data.workingDir.startsWith('/') ?
      posix.join(data.workingDir, entry) : undefined)
  if (resolved !== image.entrypoint)
    throw Error(`Image ${image.tag} has entrypoint ${JSON.stringify(data.entrypoint)} (WORKDIR ${JSON.stringify(data.workingDir)}); expected ${image.entrypoint}`)
}

async function runImageTask(task, options, runCommand) {
  if (options.signal?.aborted) return runCommand(task, options)
  const buildTag = `${task.image.tag}-verify-${randomUUID()}`
  let temporary, file, attemptedBuild = false, loaded = false
  const command = argv => ({
    cwd: task.cwd, argv: argv.map(arg => arg === temporaryTag ? buildTag : arg === generatedFile ? file : arg),
  })
  try {
    if (task.dockerfile !== undefined) {
      const ignore = await defaultIgnore(task.cwd)
      temporary = await mkdtemp(join(tmpdir(), '.efc-image-'))
      file = join(temporary, 'Dockerfile')
      await writeFile(file, task.dockerfile)
      await writeFile(`${file}.dockerignore`, ignore)
    }
    if (options.signal?.aborted) return runCommand(task, options)
    attemptedBuild = true
    const result = await runCommand(command(task.argv), options)
    if (result.code !== 0 || result.cancelled) return result
    loaded = true
    const chunks = []
    let size = 0
    const stderr = Array.isArray(options.stdio) ? options.stdio[2] : options.stdio
    const inspected = await runCommand(command(task.verifyArgv), {
      ...options,
      stdio: ['ignore', 'pipe', stderr ?? 'inherit'],
      onStdout: chunk => {
        size += chunk.length
        if (size <= maxInspect) chunks.push(chunk)
      },
    })
    if (inspected.code !== 0 || inspected.cancelled) return inspected
    if (size > maxInspect) throw Error(`Docker returned excessive image metadata for ${task.image.tag}`)
    imageMetadata(Buffer.concat(chunks).toString('utf8'), task.image)
    const tagged = await runCommand(command(task.tagArgv), options)
    if (tagged.code === 0 && !tagged.cancelled) {
      const message = Buffer.from(`Verified ${task.image.tag} (${task.image.platform}, ${task.image.entrypoint})\n`)
      if (options.onStdout) options.onStdout(message)
      else if (!options.stdio || options.stdio === 'inherit' || options.stdio[1] === 'inherit') process.stdout.write(message)
    }
    return tagged
  } finally {
    if (attemptedBuild) {
      const cleaned = await runCommand(command(task.cleanupArgv), {
        stdio: 'ignore', signal: AbortSignal.timeout(5000),
      }).then(result => result.code === 0, () => false)
      if (loaded && !cleaned) {
        const message = Buffer.from(`Docker could not remove temporary image ${buildTag}\n`)
        if (options.onStderr) options.onStderr(message)
        else if (!options.stdio || options.stdio === 'inherit' || options.stdio[2] === 'inherit') process.stderr.write(message)
      }
    }
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}

module.exports = { platforms, prepareImageTask, readImage, runImageTask }
