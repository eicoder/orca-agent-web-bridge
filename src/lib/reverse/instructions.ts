// Loads the single-source ChatGPT collaboration instructions shipped with the plugin.
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const AWB_INSTRUCTIONS_VERSION = 'AWP/1'

let cachedInstructions: Promise<string> | null = null

export function resetInstructionsCacheForTest(): void {
  cachedInstructions = null
}

export async function loadAwbChatGPTInstructions(): Promise<string> {
  if (!cachedInstructions) {
    cachedInstructions = (async () => {
      const here = dirname(fileURLToPath(import.meta.url))
      // Works for both source layout (<repo>/src/lib/reverse) and release layout (<plugin-root>/src/lib/reverse).
      const candidate = resolve(here, '../../../AWB-chatgpt-instructions.md')
      const text = await readFile(candidate, 'utf8')
      return text.replace(/\r\n/g, '\n').trim()
    })()
  }
  try {
    return await cachedInstructions
  } catch (error) {
    cachedInstructions = null
    throw error
  }
}
