import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DiscordApi } from './api.js'
import type { DiscordAttachment } from './types.js'

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

/**
 * Downloads received Discord attachments through `ctx.http` (honoring `builtin:proxy`) into the bot's storage
 * directory as `file://` URLs so plugins can read them reliably even after Discord CDN signatures expire.
 */
export class MediaStore {
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly api: DiscordApi,
    private readonly directory: () => Promise<string>,
    private readonly maxSize: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  async url(attachment: Pick<DiscordAttachment, 'id' | 'url' | 'filename' | 'size'>): Promise<string | undefined> {
    if (attachment.size > this.maxSize * MB) return undefined
    let task = this.pending.get(attachment.id)
    if (!task) {
      task = this.download(attachment).finally(() => this.pending.delete(attachment.id))
      this.pending.set(attachment.id, task)
    }
    return task
  }

  private async download(attachment: Pick<DiscordAttachment, 'id' | 'url' | 'filename' | 'size'>): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(attachment.id)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const data = await this.api.download(attachment.url)
      if (data.data.byteLength > this.maxSize * MB) return undefined
      const ext = extOf(attachment.filename) || extOf(data.filename)
      const safeId = attachment.id.replace(/[^\w-]/g, '_')
      const name = safeId + ext
      await writeFile(path.join(dir, name), Buffer.from(data.data))
      this.known!.set(attachment.id, name)
      return pathToFileURL(path.join(dir, name)).href
    } catch (e) {
      this.warn(`下载附件 ${attachment.filename || attachment.id} 失败: ${(e as Error).message}`)
      return undefined
    }
  }

  async cleanup(days: number): Promise<void> {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  return name ? path.extname(name).replace(/[^.\w]/g, '') : ''
}
