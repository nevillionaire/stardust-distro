// cPanel file server for Stardust Distro.
//
// It stores release files on local disk instead of Firebase Storage.
// Firebase Auth, Firestore and Cloud Functions stay as they are: the browser
// sends its Firebase ID token and this server checks the signature.
//
// Start with: node server/index.js

import { createServer } from 'node:http'
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import {
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const filesRoot = resolve(process.env.FILES_PATH || join(appRoot, 'storage-data'))
const projectId =
  process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || ''
const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
const maxUpload = Number(process.env.MAX_UPLOAD_MB || 500) * 1024 * 1024
const userQuota = Number(process.env.USER_QUOTA_MB || 10240) * 1024 * 1024
const uploadsPerMinute = Number(process.env.UPLOAD_RATE_PER_MINUTE || 30)
const allowedOrigins = (process.env.APP_ORIGIN || '')
  .split(',')
  .map((value) => value.trim().replace(/\/$/, ''))
  .filter(Boolean)

mkdirSync(filesRoot, { recursive: true })

const secret = loadSecret()
const usage = measureUsage()
const uploadCounts = new Map()

function loadSecret() {
  if (process.env.STORAGE_SECRET) return process.env.STORAGE_SECRET
  const filename = join(filesRoot, '.secret')
  if (existsSync(filename)) return readFileSync(filename, 'utf8').trim()
  const value = randomBytes(32).toString('base64url')
  writeFileSync(filename, value, { mode: 0o600 })
  return value
}

/**
 * Disk use for each account, counted from the uid inside the file path.
 * Rebuilt on start, then kept in memory, so a restart always corrects it.
 */
function measureUsage() {
  const result = Object.create(null)
  const folders = ['releases', 'batches', 'imports', 'temp', 'test']
  for (const folder of folders) {
    const root = join(filesRoot, folder)
    if (!existsSync(root)) continue
    for (const account of readdirSync(root, { withFileTypes: true })) {
      if (!account.isDirectory()) continue
      const accountRoot = join(root, account.name)
      result[account.name] = (result[account.name] || 0) + folderSize(accountRoot)
    }
  }
  return result
}

function folderSize(dir) {
  let total = 0
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        total += statSync(full).size
      } catch {
        // The file may have been removed while reading.
      }
    }
  }
  return total
}

const CONTENT_TYPES = {
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.ogg': 'audio/ogg',
}

// Extensions the app can produce. The first bytes must also match.
const ALLOWED_TYPES = {
  '.wav': 'wav',
  '.wave': 'wav',
  '.flac': 'flac',
  '.mp3': 'mp3',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.gif': 'gif',
  '.webp': 'webp',
  '.pdf': 'pdf',
  '.zip': 'zip',
  '.xml': 'text',
  '.txt': 'text',
  '.json': 'text',
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function contentTypeFor(key) {
  return CONTENT_TYPES[extname(key).toLowerCase()] || 'application/octet-stream'
}

function checkFileType(key, head) {
  const kind = ALLOWED_TYPES[extname(key).toLowerCase()]
  if (!kind) throw new HttpError(415, 'This file type is not allowed.')

  const ascii = (start, end) => head.subarray(start, end).toString('latin1')
  const reject = () => {
    throw new HttpError(415, 'The file content does not match its extension.')
  }

  switch (kind) {
    case 'wav':
      if (ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WAVE') reject()
      break
    case 'flac':
      if (ascii(0, 4) !== 'fLaC') reject()
      break
    case 'mp3':
      if (!(ascii(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0))) reject()
      break
    case 'jpeg':
      if (!(head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)) reject()
      break
    case 'png':
      if (!head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) reject()
      break
    case 'gif':
      if (!['GIF87a', 'GIF89a'].includes(ascii(0, 6))) reject()
      break
    case 'webp':
      if (ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP') reject()
      break
    case 'pdf':
      if (ascii(0, 4) !== '%PDF') reject()
      break
    case 'zip':
      if (head[0] !== 0x50 || head[1] !== 0x4b) reject()
      break
    default:
      break
  }
}

function safePath(raw) {
  if (!raw) throw new HttpError(400, 'Missing file path.')
  const cleaned = String(raw).replace(/\\/g, '/')
  if (cleaned.includes('\0')) throw new HttpError(400, 'Invalid file path.')
  const parts = cleaned.split('/').filter((part) => part && part !== '.')
  if (!parts.length || parts.some((part) => part === '..'))
    throw new HttpError(400, 'Invalid file path.')
  const full = resolve(filesRoot, ...parts)
  if (full !== filesRoot && !full.startsWith(filesRoot + sep))
    throw new HttpError(400, 'Invalid file path.')
  return { key: parts.join('/'), full }
}

function tokenFor(key) {
  return createHmac('sha256', secret).update(key).digest('base64url').slice(0, 43)
}

function tokenMatches(key, token) {
  const expected = Buffer.from(tokenFor(key))
  const actual = Buffer.from(String(token || ''))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function secretMatches(expected, given) {
  const a = Buffer.from(String(expected || ''))
  const b = Buffer.from(String(given || ''))
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b)
}

function originOf(req) {
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN.replace(/\/$/, '')
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
    .split(',')[0]
    .trim()
  return `${proto}://${hostHeader}`
}

function fileUrl(req, key) {
  const encoded = key.split('/').map(encodeURIComponent).join('/')
  return `${originOf(req)}/files/${encoded}?token=${tokenFor(key)}`
}

function ownsPath(key, uid) {
  if (!uid) return false
  return key.includes(`/${uid}/`) || key.startsWith('temp/')
}

function checkUploadRate(uid) {
  const now = Date.now()
  const entry = uploadCounts.get(uid)
  if (!entry || now >= entry.resetAt) {
    uploadCounts.set(uid, { count: 1, resetAt: now + 60000 })
    return
  }
  if (entry.count >= uploadsPerMinute)
    throw new HttpError(429, `Too many uploads. The limit is ${uploadsPerMinute} per minute.`)
  entry.count += 1
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function applyCors(req, res) {
  const requestOrigin = req.headers.origin
  if (!requestOrigin) return
  if (allowedOrigins.length && !allowedOrigins.includes(requestOrigin)) return
  res.setHeader('Access-Control-Allow-Origin', requestOrigin)
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Storage-Secret')
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges')
}

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (String(req.headers['x-forwarded-proto'] || '').includes('https'))
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
}

// --- Firebase ID token check -------------------------------------------------

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
let keyCache = { keys: [], at: 0 }

async function publicKeys() {
  if (keyCache.keys.length && Date.now() - keyCache.at < 60 * 60 * 1000) return keyCache.keys
  const response = await fetch(JWKS_URL)
  if (!response.ok) throw new HttpError(503, 'Cannot load Firebase signing keys.')
  const body = await response.json()
  keyCache = { keys: body.keys || [], at: Date.now() }
  return keyCache.keys
}

async function verifyIdToken(token) {
  if (!projectId) throw new HttpError(503, 'FIREBASE_PROJECT_ID is not set on the server.')
  const parts = String(token).split('.')
  if (parts.length !== 3) throw new HttpError(401, 'Invalid sign-in token.')
  const [encodedHeader, encodedPayload, encodedSignature] = parts

  let header
  let payload
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
  } catch {
    throw new HttpError(401, 'Invalid sign-in token.')
  }

  if (header.alg !== 'RS256') throw new HttpError(401, 'Invalid sign-in token.')
  if (payload.aud !== projectId) throw new HttpError(401, 'Token is for another project.')
  if (payload.iss !== `https://securetoken.google.com/${projectId}`)
    throw new HttpError(401, 'Token issuer does not match.')
  if (!payload.sub) throw new HttpError(401, 'Token has no user.')
  if (!payload.exp || payload.exp * 1000 <= Date.now()) throw new HttpError(401, 'Token expired.')

  const jwk = (await publicKeys()).find((key) => key.kid === header.kid)
  if (!jwk) throw new HttpError(401, 'Unknown signing key.')

  const key = createPublicKey({ key: jwk, format: 'jwk' })
  const valid = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    key,
    Buffer.from(encodedSignature, 'base64url'),
  )
  if (!valid) throw new HttpError(401, 'Invalid token signature.')
  return payload
}

async function requireUser(req) {
  const header = String(req.headers.authorization || '')
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) throw new HttpError(401, 'Sign in to use file storage.')
  return verifyIdToken(token)
}

function requireServerSecret(req) {
  const expected = process.env.STORAGE_SERVER_SECRET
  if (!expected) throw new HttpError(503, 'STORAGE_SERVER_SECRET is not set on the server.')
  if (!secretMatches(expected, req.headers['x-storage-secret']))
    throw new HttpError(401, 'Invalid server secret.')
}

// --- Handlers ----------------------------------------------------------------

function receiveBody(req, key, full, limit, limitMessage) {
  return new Promise((resolvePromise, reject) => {
    mkdirSync(dirname(full), { recursive: true })
    const temporary = `${full}.${randomBytes(4).toString('hex')}.part`
    const output = createWriteStream(temporary)
    let size = 0
    let overLimit = false
    let settled = false

    const settle = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolvePromise(value)
    }

    // Remove the temporary file once the stream closes, after a rename or a stop.
    output.on('close', () => {
      try {
        unlinkSync(temporary)
      } catch {
        // The file was renamed or never created.
      }
    })

    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) overLimit = true
    })

    req.on('error', (error) => settle(error))
    output.on('error', (error) => settle(error))
    output.on('finish', () => {
      // Answer after the body ends. A proxy can fail if the server replies
      // while the client is still sending. The temporary file is removed on close.
      if (overLimit) {
        settle(
          new HttpError(
            413,
            limitMessage || `File is larger than ${Math.round(limit / 1024 / 1024)} MB.`,
          ),
        )
        return
      }
      try {
        const head = Buffer.alloc(16)
        const handle = openSync(temporary, 'r')
        try {
          readSync(handle, head, 0, 16, 0)
        } finally {
          closeSync(handle)
        }
        checkFileType(key, head)
        renameSync(temporary, full)
        settle(null, size)
      } catch (error) {
        settle(error)
      }
    })
    req.pipe(output)
  })
}

async function handleUpload(req, res, url, serverUpload = false) {
  const { key, full } = safePath(url.searchParams.get('path'))
  let uid = null

  if (serverUpload) {
    requireServerSecret(req)
  } else {
    const user = await requireUser(req)
    uid = user.sub
    if (!ownsPath(key, uid)) throw new HttpError(403, 'You can only write your own files.')
    checkUploadRate(uid)
  }

  let limit = maxUpload
  let limitMessage
  if (uid) {
    const remaining = userQuota - (usage[uid] || 0)
    if (remaining <= 0) throw new HttpError(413, 'Your storage quota is full.')
    if (remaining < limit) {
      limit = remaining
      limitMessage = 'This upload is larger than your remaining storage quota.'
    }
  }

  const size = await receiveBody(req, key, full, limit, limitMessage)
  if (uid) usage[uid] = (usage[uid] || 0) + size

  json(res, 200, {
    path: key,
    url: fileUrl(req, key),
    size,
    contentType: req.headers['content-type'] || contentTypeFor(key),
    uploadedAt: new Date().toISOString(),
  })
}

async function handleUrl(req, res, url) {
  const { key } = safePath(url.searchParams.get('path'))
  const user = await requireUser(req)
  if (!ownsPath(key, user.sub)) throw new HttpError(403, 'You can only read your own files.')
  json(res, 200, { url: fileUrl(req, key) })
}

async function handleMetadata(req, res, url) {
  const { key, full } = safePath(url.searchParams.get('path'))
  const user = await requireUser(req)
  if (!ownsPath(key, user.sub)) throw new HttpError(403, 'You can only read your own files.')
  if (!existsSync(full)) throw new HttpError(404, 'File not found.')
  const stat = statSync(full)
  json(res, 200, {
    path: key,
    size: stat.size,
    contentType: contentTypeFor(key),
    timeCreated: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString(),
    updated: new Date(stat.mtimeMs).toISOString(),
  })
}

async function handleDelete(req, res, url) {
  const { key, full } = safePath(url.searchParams.get('path'))
  const user = await requireUser(req)
  if (!ownsPath(key, user.sub)) throw new HttpError(403, 'You can only delete your own files.')
  if (existsSync(full)) {
    const size = statSync(full).size
    unlinkSync(full)
    usage[user.sub] = Math.max(0, (usage[user.sub] || 0) - size)
  }
  res.writeHead(204)
  res.end()
}

async function handleFile(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Method not allowed.')
  let key
  try {
    key = decodeURIComponent(url.pathname.slice('/files/'.length))
  } catch {
    throw new HttpError(400, 'Invalid file path.')
  }
  const target = safePath(key)
  if (!tokenMatches(target.key, url.searchParams.get('token')))
    throw new HttpError(403, 'Invalid or missing file token.')
  if (!existsSync(target.full)) throw new HttpError(404, 'File not found.')

  const stat = statSync(target.full)
  if (!stat.isFile()) throw new HttpError(404, 'File not found.')

  res.setHeader('Content-Type', contentTypeFor(target.key))
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'public, max-age=3600')

  const match = req.headers.range ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null
  if (match) {
    const start = match[1] ? Number(match[1]) : 0
    let end = match[2] ? Number(match[2]) : stat.size - 1
    if (start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
      res.end()
      return
    }
    end = Math.min(end, stat.size - 1)
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(target.full, { start, end }).pipe(res)
    return
  }

  res.writeHead(200, { 'Content-Length': stat.size })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(target.full).pipe(res)
}

// --- Server ------------------------------------------------------------------

const server = createServer(async (req, res) => {
  try {
    applySecurityHeaders(req, res)
    applyCors(req, res)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname

    if (pathname === '/api/storage/health') {
      json(res, 200, { ok: true })
      return
    }
    if (pathname === '/api/storage/upload' && req.method === 'POST') {
      await handleUpload(req, res, url)
      return
    }
    if (pathname === '/api/storage/server-upload' && req.method === 'POST') {
      await handleUpload(req, res, url, true)
      return
    }
    if (pathname === '/api/storage/url' && req.method === 'GET') {
      await handleUrl(req, res, url)
      return
    }
    if (pathname === '/api/storage/metadata' && req.method === 'GET') {
      await handleMetadata(req, res, url)
      return
    }
    if (pathname === '/api/storage/file' && req.method === 'DELETE') {
      await handleDelete(req, res, url)
      return
    }
    if (pathname.startsWith('/files/')) {
      await handleFile(req, res, url)
      return
    }
    json(res, 404, { error: 'Not found.' })
  } catch (error) {
    const status = error.status || 500
    if (status >= 500) console.error(error)
    if (res.headersSent) {
      res.end()
      return
    }
    json(res, status, { error: error.message || 'Server error.' })
  }
})

server.listen(port, host, () => {
  console.log(`Stardust storage server on http://${host}:${port}`)
  console.log(`Files: ${filesRoot}`)
  if (!projectId) console.warn('FIREBASE_PROJECT_ID is not set. Uploads will be refused.')
})

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  console.log(`Received ${signal}; shutting down.`)
  server.close(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
