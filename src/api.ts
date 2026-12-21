import type { Http } from '@luckylillia-dev/plugin-sdk'

export interface HttpFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<HttpFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface DiscordErrorBody {
  code?: number
  message?: string
  errors?: unknown
  retry_after?: number
  global?: boolean
}

/** Error returned by the Discord REST API v10 (non-2xx response) */
export class DiscordError extends Error {
  constructor(
    readonly method: HttpMethod,
    readonly path: string,
    readonly status: number,
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
    readonly errors?: unknown,
  ) {
    super(`Discord ${method} ${path} 失败 (${status}${code !== status ? `/${code}` : ''}): ${description}`)
    this.name = 'DiscordError'
  }
}

export interface ApiOptions {
  token: string
  /** Without trailing slash, e.g. https://discord.com/api/v10 */
  endpoint: string
  userAgent?: string
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  headers?: Record<string, string>
  signal?: AbortSignal
  /** Set false for unauthenticated endpoints like interaction callbacks if needed; defaults to true */
  auth?: boolean
}

const DEFAULT_USER_AGENT = 'DiscordBot (https://github.com/LuckyLilliaDev/lucky-lillia-plugin-discord-protocol, 0.1.0)'

/** 429 retry_after up to this many seconds is waited out and retried automatically */
const MAX_RETRY_AFTER = 30
const MAX_RATE_LIMIT_RETRIES = 3

/**
 * Discord REST API v10 client over `ctx.http`, so the builtin「代理」plugin applies automatically.
 * Handles `Authorization: Bot <token>`, required `User-Agent`, automatic 429 `retry_after` backoff,
 * and token redaction in all error messages.
 */
export class DiscordApi {
  readonly base: string
  private readonly userAgent: string

  constructor(private readonly http: Http, private readonly options: ApiOptions) {
    this.base = options.endpoint.replace(/\/+$/, '')
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  }

  async request<T = any>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, path, body, options)
      } catch (e) {
        if (
          e instanceof DiscordError
          && e.status === 429
          && e.retryAfter !== undefined
          && e.retryAfter >= 0
          && e.retryAfter <= MAX_RETRY_AFTER
          && attempt < MAX_RATE_LIMIT_RETRIES
          && !options.signal?.aborted
        ) {
          await sleep(Math.ceil(e.retryAfter * 1000), options.signal)
          continue
        }
        throw e
      }
    }
  }

  get<T = any>(path: string, options?: RequestOptions) {
    return this.request<T>('GET', path, undefined, options)
  }

  post<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('POST', path, body, options)
  }

  put<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PUT', path, body, options)
  }

  patch<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PATCH', path, body, options)
  }

  delete<T = any>(path: string, options?: RequestOptions) {
    return this.request<T>('DELETE', path, undefined, options)
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const normalized = path.startsWith('/') ? path : `/${path}`
    const url = new URL(this.base + normalized)
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }

  private async once<T>(
    method: HttpMethod,
    path: string,
    body: unknown,
    options: RequestOptions,
  ): Promise<T> {
    const headers: Record<string, string> = {
      'user-agent': this.userAgent,
      ...options.headers,
    }
    if (options.auth !== false) {
      headers.authorization = `Bot ${this.options.token}`
    }
    let payload: unknown
    if (body instanceof FormData) {
      const encoded = new Response(body)
      const ct = encoded.headers.get('content-type')
      if (ct) headers['content-type'] = ct
      payload = await encoded.arrayBuffer()
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }

    let response: Response
    try {
      response = await this.http(this.buildUrl(path, options.query), {
        method,
        headers,
        ...(payload !== undefined ? { data: payload } : {}),
        signal: options.signal,
      })
    } catch (e) {
      throw this.redact(e)
    }

    if (response.status === 204) return undefined as T

    const text = await response.text()
    let parsed: unknown
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
    }

    if (response.ok) {
      return (parsed !== undefined ? parsed : undefined) as T
    }

    const err = (parsed && typeof parsed === 'object' ? parsed : {}) as DiscordErrorBody
    const retryAfter = parseRetryAfter(err.retry_after, response.headers)
    const description = err.message || response.statusText || text.slice(0, 200) || '未知错误'
    throw this.redact(new DiscordError(
      method,
      path,
      response.status,
      typeof err.code === 'number' ? err.code : response.status,
      description,
      retryAfter,
      err.errors,
    ))
  }

  /** Downloads a Discord CDN / attachment URL via `ctx.http` so global proxy settings apply. */
  async download(url: string, signal?: AbortSignal): Promise<HttpFile> {
    try {
      return await fetchHttpFile(this.http, url, signal)
    } catch (e) {
      throw this.redact(e)
    }
  }

  /** Strips the bot token if it ever appears in a network/runtime error message. */
  redact<E>(e: E): E {
    if (e instanceof Error && this.options.token && e.message.includes(this.options.token)) {
      e.message = e.message.split(this.options.token).join('<token>')
    }
    return e
  }
}

function parseRetryAfter(bodyRetry: unknown, headers: Headers): number | undefined {
  if (typeof bodyRetry === 'number' && Number.isFinite(bodyRetry)) return bodyRetry
  for (const name of ['retry-after', 'x-ratelimit-reset-after']) {
    const raw = headers.get(name)
    if (!raw) continue
    const num = Number(raw)
    if (Number.isFinite(num) && num >= 0) return num
  }
  return undefined
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, Math.max(0, ms))
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
