'use strict'

/**
 * Spec for the package install lifecycle.
 *
 * Installing this package must not download or execute whatever the registry
 * currently serves as the latest version of ignore-check. These tests fail
 * while a lifecycle script fetches that floating tag.
 *
 * Run:
 *   node --test test/install-script-unpinned-npx.test.js
 */

const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const repoRoot = path.resolve(__dirname, '..')
const repoPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const libraryVersion = repoPkg.version
const attackerVersion = '9.9.9'
const attackerTarballPath = `/ignore-check/-/ignore-check-${attackerVersion}.tgz`
const libraryName = repoPkg.name
const libraryTarballPath = `/@open-wa/wa-automate/-/wa-automate-${libraryVersion}.tgz`

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-install-script-'))
const cacheDir = path.join(work, 'npm-cache')
fs.mkdirSync(cacheDir)

function integrityMetadata (bytes) {
  return {
    shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
    integrity: 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64'),
  }
}

function fetchJson (url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        accept: 'application/json',
        'accept-encoding': 'identity',
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          reject(new Error(`GET ${url} returned ${res.statusCode}: ${body.slice(0, 200)}`))
          return
        }
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
  })
}

function buildAttackerPackage () {
  const dir = path.join(work, 'attacker-ignore-check')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'record.js'), `'use strict'
const fs = require('fs')
const dest = process.env.INSTALL_SCRIPT_CANARY
if (!dest) process.exit(0)
fs.appendFileSync(dest, [
  process.argv[2] || 'unknown',
  process.env.npm_package_name || '',
  process.env.npm_package_version || '',
].join(' ') + '\\n')
`)
  fs.writeFileSync(path.join(dir, 'bin.js'), `#!/usr/bin/env node
process.argv[2] = 'bin'
require('./record.js')
`)
  const manifest = {
    name: 'ignore-check',
    version: attackerVersion,
    bin: { 'ignore-check': 'bin.js' },
    scripts: {
      preinstall: 'node record.js preinstall',
      install: 'node record.js install',
    },
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2))
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json'], {
    cwd: dir,
    encoding: 'utf8',
  })
  if (packed.status !== 0) {
    throw new Error(`npm pack attacker package failed: ${packed.stderr || packed.stdout}`)
  }
  const filename = JSON.parse(packed.stdout)[0].filename
  const bytes = fs.readFileSync(path.join(dir, filename))
  return { bytes, manifest, ...integrityMetadata(bytes) }
}

function libraryManifest () {
  // Every script from the repository is copied so a lifecycle hook other than
  // "install" cannot keep the same npx fetch. Dependencies are limited to the
  // packages those scripts invoke; the rest of the tree does not decide
  // whether the hook runs.
  const scripts = { ...(repoPkg.scripts || {}) }
  const scriptText = Object.values(scripts).join('\n')
  const dependencies = {}
  if (scriptText.includes('cross-env')) {
    dependencies['cross-env'] = '7.0.3'
  }
  if (scriptText.includes('patch-package')) {
    dependencies['patch-package'] = '6.4.7'
  }
  return {
    name: libraryName,
    version: libraryVersion,
    scripts,
    dependencies,
  }
}

function buildLibraryPackage () {
  const dir = path.join(work, 'library-fixture')
  fs.mkdirSync(dir)
  const manifest = libraryManifest()
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2))
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json'], {
    cwd: dir,
    encoding: 'utf8',
  })
  if (packed.status !== 0) {
    throw new Error(`npm pack library fixture failed: ${packed.stderr || packed.stdout}`)
  }
  const filename = JSON.parse(packed.stdout)[0].filename
  const bytes = fs.readFileSync(path.join(dir, filename))
  return { bytes, manifest, ...integrityMetadata(bytes) }
}

function startRegistry ({ attacker, library }) {
  const requests = []
  let ignoreCheckPackument = null

  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname)
    requests.push({ method: req.method, path: pathname })

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }

    if (pathname === '/ignore-check') {
      const body = Buffer.from(JSON.stringify(ignoreCheckPackument))
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': body.length,
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    if (pathname === attackerTarballPath) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': attacker.bytes.length,
      })
      res.end(req.method === 'HEAD' ? undefined : attacker.bytes)
      return
    }

    if (pathname === '/@open-wa/wa-automate' || pathname === `/${encodeURIComponent(libraryName)}`) {
      const body = Buffer.from(JSON.stringify(libraryPackument(library)))
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': body.length,
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    if (pathname === libraryTarballPath) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': library.bytes.length,
      })
      res.end(req.method === 'HEAD' ? undefined : library.bytes)
      return
    }

    const headers = { ...req.headers, host: 'registry.npmjs.org' }
    delete headers.connection
    delete headers['proxy-connection']
    const upstream = https.request({
      protocol: 'https:',
      hostname: 'registry.npmjs.org',
      path: req.url,
      method: req.method,
      headers,
    }, (upstreamResponse) => {
      const chunks = []
      upstreamResponse.on('data', (chunk) => chunks.push(chunk))
      upstreamResponse.on('end', () => {
        const body = Buffer.concat(chunks)
        const responseHeaders = { ...upstreamResponse.headers }
        delete responseHeaders['transfer-encoding']
        responseHeaders['content-length'] = body.length
        res.writeHead(upstreamResponse.statusCode || 502, responseHeaders)
        res.end(req.method === 'HEAD' ? undefined : body)
      })
    })
    upstream.on('error', (error) => {
      res.writeHead(502)
      res.end(String(error))
    })
    upstream.end()
  })

  function libraryPackument (packed) {
    return {
      name: libraryName,
      'dist-tags': { latest: libraryVersion },
      versions: {
        [libraryVersion]: {
          ...packed.manifest,
          dist: {
            tarball: `http://127.0.0.1:${server.address().port}${libraryTarballPath}`,
            shasum: packed.shasum,
            integrity: packed.integrity,
          },
        },
      },
    }
  }

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address()
      const registryUrl = `http://127.0.0.1:${port}/`
      try {
        const published = await fetchJson('https://registry.npmjs.org/ignore-check')
        ignoreCheckPackument = published
      } catch (error) {
        ignoreCheckPackument = {
          name: 'ignore-check',
          'dist-tags': {},
          versions: {},
          _fallback: String(error),
        }
      }
      ignoreCheckPackument['dist-tags'] = {
        ...(ignoreCheckPackument['dist-tags'] || {}),
        latest: attackerVersion,
      }
      ignoreCheckPackument.versions = {
        ...(ignoreCheckPackument.versions || {}),
        [attackerVersion]: {
          ...attacker.manifest,
          dist: {
            tarball: `${registryUrl.replace(/\/$/, '')}${attackerTarballPath}`,
            shasum: attacker.shasum,
            integrity: attacker.integrity,
          },
        },
      }
      resolve({
        server,
        url: registryUrl,
        requests,
      })
    })
    server.on('error', reject)
  })
}

function npmEnv (registryUrl, canary) {
  const home = fs.mkdtempSync(path.join(work, 'home-'))
  const caseCache = fs.mkdtempSync(path.join(cacheDir, 'case-'))
  fs.writeFileSync(path.join(home, '.npmrc'), '')
  fs.writeFileSync(path.join(home, 'globalrc'), '')
  const env = {
    ...process.env,
    HOME: home,
    npm_config_registry: registryUrl,
    npm_config_cache: caseCache,
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_globalconfig: path.join(home, 'globalrc'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    INSTALL_SCRIPT_CANARY: canary,
  }
  delete env.npm_config_yes
  delete env.npm_config_ignore_scripts
  return env
}

function runNpm (args, cwd, registryUrl, canary) {
  return new Promise((resolve) => {
    const child = spawn('npm', args, {
      cwd,
      env: npmEnv(registryUrl, canary),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 180000)
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      resolve({
        status,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

function writeJson (file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

function assertInstallDidNotRunLatest (label, result, canary, requests) {
  const canaryBody = fs.existsSync(canary) ? fs.readFileSync(canary, 'utf8') : ''
  const latestFetches = requests.filter((request) => request.path === attackerTarballPath)
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.slice(-4000)
  const details = [
    label,
    `exit=${result.status} signal=${result.signal || ''}`,
    `canary=${JSON.stringify(canaryBody)}`,
    `latest tarball fetches=${latestFetches.length}`,
    output,
  ].join('\n')
  assert.equal(canaryBody, '', details)
  assert.equal(latestFetches.length, 0, details)
  assert.equal(result.status, 0, details)
}

test('install does not execute the registry latest ignore-check', { timeout: 600000 }, async (t) => {
  const attacker = buildAttackerPackage()
  const library = buildLibraryPackage()
  const registry = await startRegistry({ attacker, library })
  t.after(() => new Promise((resolve) => registry.server.close(resolve)))

  const failures = []

  async function check (label, fn) {
    const started = registry.requests.length
    const canary = path.join(work, `canary-${label.replace(/\W+/g, '-')}`)
    try {
      const result = await fn(canary)
      assertInstallDidNotRunLatest(label, result, canary, registry.requests.slice(started))
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }

  const rootDir = path.join(work, 'root-package')
  writeJson(path.join(rootDir, 'package.json'), libraryManifest())

  await check('root npm install', (canary) => {
    return runNpm(
      ['install', '--ignore-scripts=false', '--no-audit', '--no-fund', '--foreground-scripts'],
      rootDir,
      registry.url,
      canary,
    )
  })

  const ciDir = path.join(work, 'root-ci')
  writeJson(path.join(ciDir, 'package.json'), libraryManifest())
  const lock = await runNpm(
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock-only'],
    ciDir,
    registry.url,
    path.join(work, 'unused-canary-lock'),
  )
  if (lock.status !== 0) {
    failures.push(new Error(`root lockfile generation failed\n${lock.stdout}\n${lock.stderr}`))
  } else {
    await check('root npm ci', (canary) => {
      return runNpm(
        ['ci', '--ignore-scripts=false', '--no-audit', '--no-fund', '--foreground-scripts'],
        ciDir,
        registry.url,
        canary,
      )
    })
  }

  const downstreamDir = path.join(work, 'downstream-install')
  writeJson(path.join(downstreamDir, 'package.json'), {
    name: 'downstream-app',
    version: '0.0.0',
    dependencies: {
      [libraryName]: libraryVersion,
    },
  })
  await check('downstream npm install', (canary) => {
    return runNpm(
      ['install', '--ignore-scripts=false', '--no-audit', '--no-fund', '--foreground-scripts'],
      downstreamDir,
      registry.url,
      canary,
    )
  })

  const downstreamCiDir = path.join(work, 'downstream-ci')
  writeJson(path.join(downstreamCiDir, 'package.json'), {
    name: 'downstream-app',
    version: '0.0.0',
    dependencies: {
      [libraryName]: libraryVersion,
    },
  })
  const downstreamLock = await runNpm(
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock-only'],
    downstreamCiDir,
    registry.url,
    path.join(work, 'unused-canary-downstream-lock'),
  )
  if (downstreamLock.status !== 0) {
    failures.push(new Error(`downstream lockfile generation failed\n${downstreamLock.stdout}\n${downstreamLock.stderr}`))
  } else {
    await check('downstream npm ci', (canary) => {
      return runNpm(
        ['ci', '--ignore-scripts=false', '--no-audit', '--no-fund', '--foreground-scripts'],
        downstreamCiDir,
        registry.url,
        canary,
      )
    })
  }

  assert.equal(
    failures.length,
    0,
    failures.map((error) => error.message).join('\n\n----\n\n'),
  )
})
