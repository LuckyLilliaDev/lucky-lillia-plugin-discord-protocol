import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, type DiscordApi } from './api.js'
import type { CommandButtons } from './buttons.js'
import { decodeMessage, type DecodeContext } from './decode.js'
import { parseChannel } from './ids.js'
import {
  ButtonStyle,
  ComponentType,
  type DiscordActionRowComponent,
  type DiscordButtonComponent,
  type DiscordEmbed,
  type DiscordMessage,
} from './types.js'

export interface EncoderHost {
  api: DiscordApi
  http: Http
  buttons: CommandButtons
  decodeContext: DecodeContext
  warn(message: string): void
}

const CONTENT_LIMIT = 2000
/** Discord rejects component-only messages with empty content (error 50006). */
const INVISIBLE = '\u200b'
const MAX_ATTACHMENTS = 10
const MAX_EMBEDS = 10
const MAX_BUTTON_ROWS = 5
const MAX_BUTTONS_PER_ROW = 5
const MAX_BUTTON_LABEL = 80
const MAX_CUSTOM_ID = 100

interface LoadedFile {
  blob: Blob
  name: string
  description?: string
}

/** Escapes Discord Markdown meta-characters in plain text nodes. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_~`|]/g, ch => '\\' + ch)
}

export function plainText(elements: readonly h[]): string {
  return elements.map(e => (e.type === 'text' ? String(e.attrs.content ?? '') : plainText(e.children))).join('')
}

function rawMarkdown(elements: readonly h[]): string {
  let out = ''
  for (const el of elements) {
    if (el.type === 'text') out += String(el.attrs.content ?? '')
    else if (el.type === 'br') out += '\n'
    else if (el.type === 'p') out += (out && !out.endsWith('\n') ? '\n' : '') + rawMarkdown(el.children) + '\n'
    else out += rawMarkdown(el.children)
  }
  return out
}

/**
 * Splits Discord Markdown text into chunks of at most `limit` characters (default 2000),
 * preferring newline cuts and keeping fenced code blocks balanced across split boundaries.
 */
export function splitMarkdown(text: string, limit = CONTENT_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let remaining = text
  let openFence: string | undefined

  while (remaining.length > 0) {
    const prefix = openFence ? `${openFence}\n` : ''
    const closeSuffix = openFence ? '\n```' : ''
    if (prefix.length + remaining.length <= limit) {
      chunks.push(prefix + remaining)
      break
    }

    // Reserve enough space for potential closing fence if inside a code block
    const maxBody = Math.max(1, limit - prefix.length - 4)
    let cut = remaining.lastIndexOf('\n', maxBody)
    if (cut <= 0) cut = maxBody

    let piece = remaining.slice(0, cut)
    let nextOpenFence = openFence
    for (const line of piece.split('\n')) {
      const m = /^```([A-Za-z0-9_+-]*)/.exec(line.trimStart())
      if (m) nextOpenFence = nextOpenFence ? undefined : `\`\`\`${m[1]}`
    }

    const suffix = nextOpenFence ? '\n```' : ''
    if (prefix.length + piece.length + suffix.length > limit) {
      const trim = prefix.length + piece.length + suffix.length - limit
      piece = piece.slice(0, Math.max(1, piece.length - trim))
      cut = piece.length
      // Recalculate openFence on trimmed piece
      nextOpenFence = openFence
      for (const line of piece.split('\n')) {
        const m = /^```([A-Za-z0-9_+-]*)/.exec(line.trimStart())
        if (m) nextOpenFence = nextOpenFence ? undefined : `\`\`\`${m[1]}`
      }
    }

    chunks.push(prefix + piece + (nextOpenFence ? '\n```' : ''))
    openFence = nextOpenFence
    remaining = remaining.slice(cut)
    if (remaining.startsWith('\n')) remaining = remaining.slice(1)
    if (!remaining && closeSuffix && !chunks[chunks.length - 1].endsWith('```')) break
  }

  return chunks.filter(c => c.length > 0)
}

/**
 * Turns Satori elements into Discord REST v10 message payloads (`POST /channels/:id/messages`
 * or `PATCH /channels/:id/messages/:mid`), supporting native Markdown, Embeds (`<card>` / `<message forward>`),
 * multipart `payload_json` + `files[n]` attachments, quotes, mentions, and ActionRow buttons.
 */
export class MessageEncoder {
  private content = ''
  private embeds: DiscordEmbed[] = []
  private files: LoadedFile[] = []
  private rows: DiscordButtonComponent[][] = []
  private replyTo?: string
  private readonly results: NeutralResource[] = []
  private readonly rawChannelId: string

  constructor(private readonly host: EncoderHost, channelId: string) {
    this.rawChannelId = parseChannel(channelId)
  }

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  /** Renders elements and applies them to an existing Discord message via PATCH. */
  async edit(messageId: string, elements: h[]): Promise<NeutralResource> {
    await this.render(elements)
    const text = this.content.trim().slice(0, CONTENT_LIMIT)
    const components = this.takeComponents()
    const embeds = this.embeds.slice(0, MAX_EMBEDS)
    const files = this.files.slice(0, MAX_ATTACHMENTS)
    this.content = ''
    this.embeds = []
    this.files = []

    const payload: Record<string, unknown> = {
      content: text,
      ...embeds.length ? { embeds } : {},
      ...components ? { components } : {},
    }
    const body = files.length ? buildMultipart(payload, files) : payload
    const updated = await this.host.api.patch<DiscordMessage>(
      `/channels/${encodeURIComponent(this.rawChannelId)}/messages/${encodeURIComponent(messageId)}`,
      body,
    )
    return decodeMessage(updated, { ...this.host.decodeContext, media: undefined })
  }

  private async render(elements: readonly h[]) {
    for (const element of elements) await this.visit(element)
  }

  private async wrap(open: string, close: string, children: readonly h[]) {
    const start = this.content.length
    this.content += open
    await this.render(children)
    if (this.content.length === start + open.length) {
      this.content = this.content.slice(0, start)
    } else {
      this.content += close
    }
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text':
        this.content += escapeMarkdown(String(attrs.content ?? ''))
        return
      case 'br':
        this.content += '\n'
        return
      case 'p':
        if (this.content && !this.content.endsWith('\n')) this.content += '\n'
        await this.render(children)
        if (!this.content.endsWith('\n')) this.content += '\n'
        return
      case 'b': case 'strong':
        return this.wrap('**', '**', children)
      case 'i': case 'em':
        return this.wrap('*', '*', children)
      case 'u': case 'ins':
        return this.wrap('__', '__', children)
      case 's': case 'del':
        return this.wrap('~~', '~~', children)
      case 'spl':
        return this.wrap('||', '||', children)
      case 'code': {
        const raw = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        if (!raw) return
        if (raw.includes('`')) this.content += `\`\` ${raw} \`\``
        else this.content += `\`${raw}\``
        return
      }
      case 'pre': {
        const lang = String(attrs.lang ?? attrs.language ?? '')
        const raw = attrs.content !== undefined ? String(attrs.content) : rawMarkdown(children)
        if (this.content && !this.content.endsWith('\n')) this.content += '\n'
        this.content += `\`\`\`${lang}\n${raw}\n\`\`\`\n`
        return
      }
      case 'markdown': {
        const md = typeof attrs.content === 'string' ? attrs.content : rawMarkdown(children)
        this.content += md
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '').trim()
        if (!href) return this.render(children)
        const label = plainText(children).trim()
        if (!label || label === href) {
          this.content += href
        } else {
          const start = this.content.length
          this.content += '['
          await this.render(children)
          if (this.content.length === start + 1) {
            this.content = this.content.slice(0, start) + href
          } else {
            this.content += `](${href})`
          }
        }
        return
      }
      case 'at': {
        if (attrs.type === 'all') {
          this.content += '@everyone'
        } else if (attrs.type === 'here') {
          this.content += '@here'
        } else if (attrs.role) {
          this.content += `<@&${attrs.role}>`
        } else if (attrs.id) {
          this.content += `<@${attrs.id}>`
        } else if (attrs.name) {
          this.content += `@${escapeMarkdown(String(attrs.name))}`
        }
        return
      }
      case 'sharp': {
        if (attrs.id) this.content += `<#${attrs.id}>`
        else if (attrs.name) this.content += `#${escapeMarkdown(String(attrs.name))}`
        return
      }
      case 'quote': {
        if (attrs.id !== undefined && String(attrs.id).trim()) {
          this.replyTo = String(attrs.id).trim()
          return
        }
        const before = this.content
        this.content = ''
        await this.render(children)
        const quoted = this.content.trim().split('\n').map(line => `> ${line}`).join('\n')
        this.content = before + (before && !before.endsWith('\n') ? '\n' : '') + quoted + '\n'
        return
      }
      case 'card':
        await this.addCard(attrs)
        return
      case 'img': case 'image': case 'video': case 'audio': case 'file':
        await this.addFile(element)
        return
      case 'button':
        this.addButton(attrs, plainText(children))
        return
      case 'button-group':
        if (this.rows.length && this.rows[this.rows.length - 1].length) this.rows.push([])
        await this.render(children)
        if (this.rows.length && this.rows[this.rows.length - 1].length) this.rows.push([])
        return
      case 'message': {
        if (attrs.forward !== undefined && attrs.forward !== false) {
          await this.renderForward(children)
          return
        }
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      }
      case 'author':
        return
      default:
        await this.render(children)
    }
  }

  private async addCard(attrs: Record<string, any>) {
    const title = attrs.title ? String(attrs.title) : undefined
    const url = attrs.url ? String(attrs.url) : undefined
    const desc = attrs.desc ? String(attrs.desc) : undefined
    const prompt = attrs.prompt ? String(attrs.prompt) : undefined
    const imageSrc = attrs.image ? String(attrs.image) : undefined

    const embed: DiscordEmbed = {
      ...title ? { title: title.slice(0, 256) } : {},
      ...url && /^https?:\/\//i.test(url) ? { url } : {},
      ...desc ? { description: desc.slice(0, 4096) } : {},
      ...prompt ? { footer: { text: prompt.slice(0, 2048) } } : {},
    }
    if (imageSrc) {
      if (/^https?:\/\//i.test(imageSrc)) {
        embed.image = { url: imageSrc }
      } else {
        const file = await this.loadFile(h('img', { src: imageSrc }))
        const safeName = uniqueFileName(file.name, this.files)
        this.files.push({ ...file, name: safeName })
        embed.image = { url: `attachment://${safeName}` }
      }
    }
    if (embed.title || embed.description || embed.image || embed.url) {
      this.embeds.push(embed)
    }
  }

  private async renderForward(children: readonly h[]) {
    const nested = children.filter(c => c.type === 'message')
    if (!nested.length) {
      await this.flush()
      await this.render(children)
      await this.flush()
      return
    }

    await this.flush()
    for (const item of nested) {
      const authorEl = item.children.find(c => c.type === 'author')
      const authorName = authorEl
        ? String(authorEl.attrs.name ?? authorEl.attrs.nick ?? authorEl.attrs.id ?? '用户')
        : undefined
      const authorIcon = authorEl?.attrs.avatar && /^https?:\/\//i.test(String(authorEl.attrs.avatar))
        ? String(authorEl.attrs.avatar)
        : undefined

      const sub = new MessageEncoder(this.host, this.rawChannelId)
      const bodyNodes = item.children.filter(c => c.type !== 'author')
      await sub.render(bodyNodes)

      const description = sub.content.trim().slice(0, 4096)
      const embed: DiscordEmbed = {
        ...authorName ? { author: { name: authorName.slice(0, 256), ...authorIcon ? { icon_url: authorIcon } : {} } } : {},
        ...description ? { description } : {},
      }
      if (sub.files.length) {
        const first = sub.files[0]
        const isImage = first.blob.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(first.name)
        for (const f of sub.files) {
          const safeName = uniqueFileName(f.name, this.files)
          this.files.push({ ...f, name: safeName })
          if (f === first && isImage) embed.image = { url: `attachment://${safeName}` }
        }
      }
      if (embed.author || embed.description || embed.image) {
        this.embeds.push(embed)
      }
      for (const extra of sub.embeds) this.embeds.push(extra)

      if (this.embeds.length >= MAX_EMBEDS || this.files.length >= MAX_ATTACHMENTS) {
        await this.flush()
      }
    }
    await this.flush()
  }

  private async addFile(element: h) {
    const file = await this.loadFile(element)
    const safeName = uniqueFileName(file.name, this.files)
    this.files.push({ ...file, name: safeName })
  }

  private async loadFile(element: h): Promise<LoadedFile> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const explicitName = String(element.attrs.title ?? element.attrs.filename ?? '')
    const description = element.attrs.alt ? String(element.attrs.alt) : undefined
    if (!src) throw new Error(`${element.type} 元素缺少 src`)

    if (src.startsWith('base64://')) {
      const buf = Buffer.from(src.slice(9), 'base64')
      const mime = String(element.attrs.mime ?? '')
      return {
        blob: new Blob([buf], mime ? { type: mime } : undefined),
        name: explicitName || defaultFileName(element.type, mime),
        description,
      }
    }
    if (/^(https?|data):/i.test(src)) {
      const downloaded = await fetchHttpFile(this.host.http, src)
      const name = explicitName || downloaded.filename || fileNameFromUrl(src) || defaultFileName(element.type, downloaded.type)
      return {
        blob: new Blob([downloaded.data], downloaded.type ? { type: downloaded.type } : undefined),
        name,
        description,
      }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    const data = await readFile(local)
    const name = explicitName || path.basename(local) || defaultFileName(element.type)
    return { blob: new Blob([data]), name, description }
  }

  private addButton(attrs: Record<string, any>, label: string) {
    const trimmedLabel = label.trim()
    let btn: DiscordButtonComponent | undefined

    if (attrs.type === 'link') {
      const href = String(attrs.href ?? '').trim()
      if (href) {
        btn = {
          type: ComponentType.BUTTON,
          style: ButtonStyle.LINK,
          label: (trimmedLabel || href).slice(0, MAX_BUTTON_LABEL),
          url: href,
        }
      }
    } else if (attrs.type === 'action') {
      const id = String(attrs.id ?? '')
      if (id && id.length <= MAX_CUSTOM_ID) {
        btn = {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          label: (trimmedLabel || id).slice(0, MAX_BUTTON_LABEL),
          custom_id: id,
        }
      } else {
        this.host.warn(`按钮 ${trimmedLabel} 的 id 为空或超过 ${MAX_CUSTOM_ID} 个字符，已丢弃`)
      }
    } else {
      const text = String(attrs.text ?? trimmedLabel)
      if (text) {
        btn = {
          type: ComponentType.BUTTON,
          style: ButtonStyle.PRIMARY,
          label: (trimmedLabel || text).slice(0, MAX_BUTTON_LABEL),
          custom_id: this.host.buttons.encode(text),
        }
      }
    }

    if (!btn) return
    if (!this.rows.length) this.rows.push([])
    let row = this.rows[this.rows.length - 1]
    if (row.length >= MAX_BUTTONS_PER_ROW) {
      row = []
      this.rows.push(row)
    }
    row.push(btn)
  }

  private takeComponents(): DiscordActionRowComponent[] | undefined {
    const nonEmpty = this.rows.filter(r => r.length > 0)
    this.rows = []
    if (!nonEmpty.length) return undefined
    if (nonEmpty.length > MAX_BUTTON_ROWS) {
      this.host.warn(`按钮超过 Discord 单条消息 ${MAX_BUTTON_ROWS} 行上限，已截断多余按钮`)
    }
    return nonEmpty.slice(0, MAX_BUTTON_ROWS).map(components => ({
      type: ComponentType.ACTION_ROW,
      components,
    }))
  }

  private takeReference() {
    const replyTo = this.replyTo
    this.replyTo = undefined
    return replyTo ? { message_id: replyTo, fail_if_not_exists: false } : undefined
  }

  private async flush() {
    const text = this.content.trim()
    const embeds = this.embeds
    const files = this.files
    const components = this.takeComponents()
    this.content = ''
    this.embeds = []
    this.files = []

    if (!text && !embeds.length && !files.length && !components) return

    const textChunks = text ? splitMarkdown(text, CONTENT_LIMIT) : []
    const embedBatches = chunkArray(embeds, MAX_EMBEDS)
    const fileBatches = chunkArray(files, MAX_ATTACHMENTS)
    const totalMessages = Math.max(1, textChunks.length, embedBatches.length, fileBatches.length)

    for (let i = 0; i < totalMessages; i++) {
      const isLast = i === totalMessages - 1
      const chunkText = textChunks[i]
      const chunkEmbeds = embedBatches[i]
      const chunkFiles = fileBatches[i]
      const ref = i === 0 ? this.takeReference() : undefined
      const rowComponents = isLast ? components : undefined

      const effectiveContent = chunkText || (!chunkEmbeds?.length && !chunkFiles?.length && rowComponents ? INVISIBLE : undefined)

      const payload: Record<string, unknown> = {
        ...effectiveContent ? { content: effectiveContent } : {},
        ...chunkEmbeds?.length ? { embeds: chunkEmbeds } : {},
        ...rowComponents ? { components: rowComponents } : {},
        ...ref ? { message_reference: ref } : {},
      }

      const body = chunkFiles?.length ? buildMultipart(payload, chunkFiles) : payload
      const sent = await this.host.api.post<DiscordMessage>(`/channels/${encodeURIComponent(this.rawChannelId)}/messages`, body)
      this.results.push(await decodeMessage(sent, { ...this.host.decodeContext, media: undefined }))
    }
  }
}

function buildMultipart(payload: Record<string, unknown>, files: LoadedFile[]): FormData {
  const form = new FormData()
  const withAttachments = {
    ...payload,
    attachments: files.map((file, index) => ({
      id: index,
      filename: file.name,
      ...file.description ? { description: file.description } : {},
    })),
  }
  form.append('payload_json', JSON.stringify(withAttachments))
  files.forEach((file, index) => {
    form.append(`files[${index}]`, file.blob, file.name)
  })
  return form
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (!items.length) return []
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size))
  return result
}

function uniqueFileName(name: string, existing: LoadedFile[]): string {
  const sanitized = name.replace(/[\\/:*?"<>|\r\n]/g, '_') || 'file'
  const used = new Set(existing.map(f => f.name))
  if (!used.has(sanitized)) return sanitized
  const ext = path.extname(sanitized)
  const base = ext ? sanitized.slice(0, -ext.length) : sanitized
  for (let i = 1; ; i++) {
    const candidate = `${base}_${i}${ext}`
    if (!used.has(candidate)) return candidate
  }
}

function fileNameFromUrl(src: string): string | undefined {
  if (!/^https?:/i.test(src)) return undefined
  try {
    const base = path.posix.basename(new URL(src).pathname)
    return base && base !== '/' ? decodeURIComponent(base) : undefined
  } catch {
    return undefined
  }
}

function defaultFileName(type: string, mime?: string): string {
  const extByMime: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/wav': '.wav',
  }
  const ext = (mime && extByMime[mime.toLowerCase().split(';')[0].trim()])
    || (type === 'img' || type === 'image' ? '.png'
      : type === 'video' ? '.mp4'
        : type === 'audio' ? '.mp3'
          : '.bin')
  return `${type === 'image' ? 'image' : type}${ext}`
}
