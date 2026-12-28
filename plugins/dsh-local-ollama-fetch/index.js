/**
 * 本地 Ollama 长请求超时修复。
 *
 * 本机 CPU 推理时，包含约 1.6 万 token 的请求仅预填充就要 5 分钟以上，而
 * Node.js 自带 fetch（undici）默认 headersTimeout = 300000ms，会在 Ollama
 * 还没返回响应头时就中断请求，表现为 DSH 中 “Request timed out ... waiting
 * for response headers”、inputTokens/outputTokens 均为 0。
 *
 * 本插件只对本地 Ollama 地址改用基于 node:http 的 fetch 实现（无 5 分钟
 * 响应头超时），等待时长由 DSH 的 timeoutMs / streamIdleTimeoutMs 控制；
 * 其它请求保持原样。
 */
import http from 'node:http'
import { Readable } from 'node:stream'

const LOCAL_OLLAMA_HOSTS = new Set(['127.0.0.1', 'localhost'])
const LOCAL_OLLAMA_PORT = '11434'

// 不应出现在用户态 Response 中的逐跳头。
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * 判断一个 fetch 参数是否指向本机 Ollama 的 OpenAI 兼容端点。
 * @param {string | URL | { url?: string } | undefined} input
 * @returns {boolean}
 */
export function isLocalOllamaUrl(input) {
  let raw
  if (typeof input === 'string') raw = input
  else if (input instanceof URL) raw = input.href
  else if (input !== null && typeof input === 'object' && typeof input.url === 'string') raw = input.url
  else return false
  try {
    const url = new URL(raw)
    return url.protocol === 'http:'
      && LOCAL_OLLAMA_HOSTS.has(url.hostname)
      && url.port === LOCAL_OLLAMA_PORT
  } catch {
    return false
  }
}

function toUrl(input) {
  if (input instanceof URL) return new URL(input.href)
  if (typeof input === 'string') return new URL(input)
  if (input !== null && typeof input === 'object' && typeof input.url === 'string') return new URL(input.url)
  throw new TypeError('local-ollama-fetch: unsupported fetch input')
}

function toNodeHeaders(input) {
  /** @type {Record<string, string>} */
  const headers = {}
  if (input === undefined || input === null) return headers
  for (const [name, value] of new Headers(input).entries()) headers[name] = value
  return headers
}

function writeBody(request, body) {
  if (body === undefined || body === null) {
    request.end()
    return
  }
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    request.end(body)
    return
  }
  if (ArrayBuffer.isView(body)) {
    request.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength))
    return
  }
  if (body instanceof ArrayBuffer) {
    request.end(Buffer.from(body))
    return
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    void (async () => {
      try {
        for await (const chunk of body) request.write(chunk)
        request.end()
      } catch (error) {
        request.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    })()
    return
  }
  request.destroy(new TypeError('local-ollama-fetch: unsupported request body type'))
}

function toResponse(incoming) {
  const headers = new Headers()
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]
    const value = incoming.rawHeaders[index + 1]
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue
    try {
      headers.append(name, value)
    } catch {
      // 忽略无法写入 Headers 的非法头，保留其余响应。
    }
  }
  const status = incoming.statusCode ?? 500
  const init = { status, statusText: incoming.statusMessage ?? '', headers }
  if (status === 204 || status === 304) {
    incoming.resume()
    return new Response(null, init)
  }
  return new Response(Readable.toWeb(incoming), init)
}

/**
 * 本机 Ollama 专用的 fetch 实现。等待响应头没有固定上限，取消由调用方的
 * AbortSignal（OpenAI SDK 的 timeout / DSH 的流空闲超时）控制。
 * @param {string | URL | { url?: string }} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export function ollamaFetch(input, init = {}) {
  try {
    const url = toUrl(input)
    const options = {
      method: String(init.method ?? 'GET').toUpperCase(),
      headers: toNodeHeaders(init.headers),
      signal: init.signal ?? undefined,
    }
    return new Promise((resolve, reject) => {
      const request = http.request(url, options, (incoming) => {
        try {
          resolve(toResponse(incoming))
        } catch (error) {
          incoming.destroy()
          reject(error)
        }
      })
      request.on('error', reject)
      writeBody(request, init.body)
    })
  } catch (error) {
    return Promise.reject(error)
  }
}

export function apply(ctx) {
  const originalFetch = globalThis.fetch
  if (typeof originalFetch !== 'function') {
    ctx.logger?.warn?.('local-ollama-fetch: globalThis.fetch is unavailable; timeout patch not installed')
    return
  }

  const patchedFetch = (input, init) => {
    if (isLocalOllamaUrl(input)) return ollamaFetch(input, init)
    return originalFetch(input, init)
  }

  globalThis.fetch = patchedFetch
  ctx.effect(() => () => {
    // 热重载时可能已有新的包装函数接管 globalThis.fetch，只在仍然是自己时恢复。
    if (globalThis.fetch === patchedFetch) globalThis.fetch = originalFetch
  }, 'local-ollama-fetch')
}
