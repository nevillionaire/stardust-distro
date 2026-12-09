// src/services/storage.js
//
// Drop-in replacement for the parts of firebase/storage this app uses.
// Files go to the cPanel server in server/index.js instead of Firebase Storage.
// The browser still signs in with Firebase Auth and sends its ID token.

import { auth } from '../firebase'

const BASE = `${(import.meta.env.VITE_STORAGE_API_URL || '').replace(/\/$/, '')}/api/storage`

function normalisePath(value) {
  const path = String(value || '').replace(/^\/+/, '')
  if (!path) throw new Error('A storage path is required.')
  return path
}

async function authHeader() {
  const user = auth.currentUser
  if (!user) throw new Error('Sign in to upload or delete files.')
  return `Bearer ${await user.getIdToken()}`
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: { Authorization: await authHeader(), ...(options.headers || {}) },
  })
  if (!response.ok) {
    let message = `Storage request failed (${response.status}).`
    try {
      const body = await response.json()
      if (body?.error) message = body.error
    } catch {
      // The response had no JSON body.
    }
    throw new Error(message)
  }
  if (response.status === 204) return null
  return response.json()
}

export function ref(path) {
  const value = normalisePath(path)
  return { path: value, fullPath: value }
}

function send(file, path, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    authHeader()
      .then((authorization) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', `${BASE}/upload?path=${encodeURIComponent(path)}`)
        xhr.setRequestHeader('Authorization', authorization)
        xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream')
        if (onProgress) {
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable)
              onProgress((event.loaded / event.total) * 100, {
                bytesTransferred: event.loaded,
                totalBytes: event.total,
              })
          }
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText))
            } catch {
              resolve({ path, size: file.size || 0 })
            }
            return
          }
          let message = `Upload failed (${xhr.status}).`
          try {
            const body = JSON.parse(xhr.responseText)
            if (body?.error) message = body.error
          } catch {
            // The response had no JSON body.
          }
          reject(new Error(message))
        }
        xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'))
        xhr.send(file)
      })
      .catch(reject)
  })
}

export async function uploadBytes(reference, data, metadata = {}) {
  const result = await send(
    data,
    reference.path,
    metadata.contentType || data.type,
    null,
  )
  return { ref: reference, metadata: result }
}

export function uploadBytesResumable(reference, data, metadata = {}) {
  const snapshot = {
    ref: reference,
    bytesTransferred: 0,
    totalBytes: data.size || 0,
  }
  const listeners = { next: null, error: null, complete: null }

  // Start at once, like Firebase. The caller can await the task or use on().
  const task = send(data, reference.path, metadata.contentType || data.type, (percent, progress) => {
    snapshot.bytesTransferred = progress.bytesTransferred
    snapshot.totalBytes = progress.totalBytes
    if (listeners.next) listeners.next(snapshot)
  })

  return {
    snapshot,
    on(_event, next, error, complete) {
      listeners.next = next
      listeners.error = error
      listeners.complete = complete
      task
        .then((result) => {
          snapshot.bytesTransferred = result.size || snapshot.totalBytes
          snapshot.totalBytes = result.size || snapshot.totalBytes
          if (complete) complete()
        })
        .catch((failure) => {
          if (error) error(failure)
        })
      return () => {}
    },
    then: (onFulfilled, onRejected) => task.then(onFulfilled, onRejected),
    catch: (onRejected) => task.catch(onRejected),
  }
}

export async function uploadString(reference, text, metadata = {}) {
  const blob = new Blob([text], { type: metadata.contentType || 'text/plain' })
  return uploadBytes(reference, blob, metadata)
}

export async function getDownloadURL(reference) {
  const body = await request(`/url?path=${encodeURIComponent(reference.path)}`)
  return body.url
}

export async function getMetadata(reference) {
  return request(`/metadata?path=${encodeURIComponent(reference.path)}`)
}

export async function deleteObject(reference) {
  await request(`/file?path=${encodeURIComponent(reference.path)}`, { method: 'DELETE' })
}
