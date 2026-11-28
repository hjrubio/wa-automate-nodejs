/**
 * Spec for the media-send path traversal.
 *
 * These tests fail while a caller-supplied filename can escape the temp
 * directory. They pass once a write and a later delete both stay inside
 * that directory, including when send or upload throws.
 *
 * Run:
 *   npm ci --ignore-scripts
 *   node -r ts-node/register/transpile-only --test test/media-filename-path-traversal.test.ts
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { describe, test } from 'node:test'
import express from 'express'
import mime from 'mime'
import { Client } from '../src/api/Client'

const ATTACKER_BYTES = Buffer.from('attacker-controlled-media-bytes')
const ORIGINAL_BYTES = Buffer.from('original-session-file-bytes')
const CHAT = '11111111111@c.us'
const NO_EXT_MIME = 'application/x-test-noext'
const JPEG_MIME = 'image/jpeg'

type Stage = 'ok' | 'throw-input' | 'throw-upload' | 'throw-send'

function dataUrl(mimeType: string): string {
  return `data:${mimeType};base64,${ATTACKER_BYTES.toString('base64')}`
}

/**
 * assertFile prefixes the caller filename with "<token>." and then joins it
 * under os.tmpdir(). A leading ".." is glued onto that token, so the payload
 * has to keep enough parent segments for the join to land on `target`.
 */
function filenameThatResolvesTo(target: string, suffix = ''): string {
  const tmp = os.tmpdir()
  const token = 'zzztoken'
  let filename = path.relative(tmp, target)
  if (suffix && filename.endsWith(suffix)) filename = filename.slice(0, -suffix.length)
  for (let i = 0; i < 16; i++) {
    const stem = `${token}.${filename}`
    const tfn = suffix && !stem.endsWith(suffix) ? `${stem}${suffix}` : stem
    if (path.join(tmp, tfn) === target) return filename
    filename = `../${filename}`
  }
  throw new Error(`could not build a traversal filename for ${target}`)
}

function createPage(stage: Stage, victim: string) {
  return {
    on() {},
    isClosed() {
      return false
    },
    async evaluate(fn: (...args: unknown[]) => unknown) {
      const src = Function.prototype.toString.call(fn)
      if (src.includes('createTemporaryFileInput')) {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          try {
            if (!fs.readFileSync(victim).equals(ORIGINAL_BYTES)) break
          } catch {
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 15))
        }
        if (stage === 'throw-input') throw new Error('temporary file input failed')
        return 'owa-file-input'
      }
      if (stage === 'throw-send') throw new Error('whatsapp send failed')
      return 'true_11111111111@c.us_MESSAGEID'
    },
    async $() {
      return {
        async uploadFile() {
          if (stage === 'throw-upload') throw new Error('upload failed')
        },
      }
    },
  }
}

function createClient(stage: Stage, victim: string): Client {
  return new Client(createPage(stage, victim) as any, { sessionId: 'session' }, {} as any)
}

async function listen(client: Client): Promise<http.Server> {
  const app = express()
  // Same parser the Easy API installs before the client middleware.
  app.use(express.json({ limit: '99mb' }))
  app.use(client.middleware(false))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function post(server: http.Server, method: string, args: unknown): Promise<void> {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server has no port')
  await fetch(`http://127.0.0.1:${address.port}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args }),
  })
}

function makeVictim(name: string): { dir: string; file: string; before: fs.Stats } {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'pt-victim-'))
  const file = path.join(dir, name)
  fs.writeFileSync(file, ORIGINAL_BYTES)
  const tmpReal = fs.realpathSync(os.tmpdir())
  const fileReal = fs.realpathSync(file)
  assert.notEqual(fileReal, tmpReal)
  assert.equal(fileReal.startsWith(`${tmpReal}${path.sep}`), false, `${fileReal} is inside the temp directory`)
  return { dir, file, before: fs.statSync(file) }
}

function assertVictimUntouched(file: string, before: fs.Stats): void {
  let after: fs.Stats
  try {
    after = fs.statSync(file)
  } catch (error) {
    assert.fail(`file outside the temp directory was deleted: ${(error as Error).message}`)
  }
  assert.equal(after.ino, before.ino, 'file outside the temp directory was replaced')
  assert.equal(String(after.mtimeNs), String(before.mtimeNs), 'file outside the temp directory was written')
  assert.deepEqual(fs.readFileSync(file), ORIGINAL_BYTES, 'file outside the temp directory changed')
  assert.equal(fs.readFileSync(file).equals(ATTACKER_BYTES), false)
}

async function withVictim(name: string, fn: (victim: { dir: string; file: string; before: fs.Stats }) => Promise<void>) {
  const victim = makeVictim(name)
  try {
    await fn(victim)
  } finally {
    fs.rmSync(victim.dir, { recursive: true, force: true })
  }
}

describe('media filename path traversal', () => {
  test('unauthenticated POST /sendImage does not write or delete outside the temp directory when send succeeds', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('ok', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendImage leaves an outside file untouched when upload throws', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-upload', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendImage leaves an outside file untouched when the page input throws', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-input', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendImage leaves an outside file untouched when send throws', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-send', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendImage named args do not write or delete outside the temp directory', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('ok', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', {
          to: CHAT,
          file: dataUrl(NO_EXT_MIME),
          filename,
          caption: 'caption',
        })
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendFile does not write or delete outside the temp directory', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-upload', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendFile', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('unauthenticated POST /sendFileFromUrl does not write or delete outside the temp directory', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('ok', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendFileFromUrl', [CHAT, dataUrl(NO_EXT_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('sendImage does not write or delete outside the temp directory', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('ok', victim.file)
      try {
        await client.sendImage(CHAT as any, dataUrl(NO_EXT_MIME) as any, filename, 'caption')
      } catch {
        // Refusing the filename is fine. Writing or deleting the outside file is not.
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('sendFile does not write or delete outside the temp directory when upload throws', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-upload', victim.file)
      try {
        await client.sendFile(CHAT as any, dataUrl(NO_EXT_MIME) as any, filename, 'caption')
      } catch {
        // Refusing the filename is fine. Writing or deleting the outside file is not.
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('sendFileFromUrl does not write or delete outside the temp directory when send throws', async () => {
    await withVictim('session.data.json', async (victim) => {
      const filename = filenameThatResolvesTo(victim.file)
      const client = createClient('throw-send', victim.file)
      try {
        await client.sendFileFromUrl(CHAT as any, dataUrl(NO_EXT_MIME), filename, 'caption')
      } catch {
        // Refusing the filename is fine. Writing or deleting the outside file is not.
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })

  test('a mime type that adds an extension still cannot write that path outside the temp directory', async () => {
    const ext = mime.getExtension(JPEG_MIME)
    assert.equal(ext, 'jpeg')
    await withVictim(`secret.${ext}`, async (victim) => {
      const filename = filenameThatResolvesTo(victim.file, `.${ext}`)
      assert.equal(filename.endsWith(ext), false)
      const client = createClient('throw-upload', victim.file)
      const server = await listen(client)
      try {
        await post(server, 'sendImage', [CHAT, dataUrl(JPEG_MIME), filename, 'caption'])
      } finally {
        server.close()
      }
      assertVictimUntouched(victim.file, victim.before)
    })
  })
})
