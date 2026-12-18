import { randomBytes } from 'node:crypto'

/** Discord button `custom_id` supports up to 100 characters. */
const INLINE = 'llb:i:'
const KEPT = 'llb:k:'
const LIMIT = 100
const KEEP = 2000

/**
 * Discord has no button that sends a message on behalf of the user: a command button is a component button
 * whose `custom_id` encodes the command text, and clicking it dispatches that text as a message from the clicker.
 */
export class CommandButtons {
  private kept = new Map<string, string>()

  encode(text: string): string {
    const inline = INLINE + text
    if (inline.length <= LIMIT) return inline
    for (const [key, value] of this.kept) if (value === text) return KEPT + key
    const key = randomBytes(9).toString('base64url')
    this.kept.set(key, text)
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value!)
    return KEPT + key
  }

  decode(customId: string | undefined): string | undefined {
    if (!customId) return undefined
    if (customId.startsWith(INLINE)) return customId.slice(INLINE.length)
    if (customId.startsWith(KEPT)) return this.kept.get(customId.slice(KEPT.length))
    return undefined
  }

  isCommand(customId: string | undefined): boolean {
    return !!customId && (customId.startsWith(INLINE) || customId.startsWith(KEPT))
  }
}
