import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { requirePermission, settingsDir } from "./permissions.js"

export interface BrowserOptions {
  /** Chrome profile used for the browser. A dedicated one by default. */
  profileDir?: string
  headless?: boolean
}

/**
 * Real Chrome through playwright-core. The profile is ours so it never fights
 * with the user's open Chrome; logins can be done once by hand in that window.
 */
export class BrowserHands {
  private context?: BrowserContext
  private page?: Page

  constructor(private readonly opts: BrowserOptions = {}) {}

  private profileDir(): string {
    return this.opts.profileDir ?? join(settingsDir(), "chrome-profile")
  }

  async ensure(): Promise<Page> {
    if (this.page) return this.page
    await requirePermission("browserControl")
    await mkdir(this.profileDir(), { recursive: true })
    this.context = await chromium.launchPersistentContext(this.profileDir(), {
      channel: "chrome",
      headless: this.opts.headless ?? false,
      viewport: null,
    })
    this.page = this.context.pages()[0] ?? (await this.context.newPage())
    return this.page
  }

  async openUrl(url: string): Promise<string> {
    const page = await this.ensure()
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 })
    return `${page.url()} - ${await page.title()}`
  }

  async click(target: string): Promise<string> {
    const page = await this.ensure()
    const candidates = [
      page.getByRole("link", { name: target, exact: false }).first(),
      page.getByRole("button", { name: target, exact: false }).first(),
      page.getByText(target, { exact: false }).first(),
      page.locator(target).first(),
    ]
    for (const locator of candidates) {
      try {
        if ((await locator.count()) === 0) continue
        await locator.click({ timeout: 8_000 })
        return `clicked ${target}`
      } catch {
        // try the next strategy
      }
    }
    throw new Error(`nothing clickable matched "${target}"`)
  }

  async type(text: string): Promise<string> {
    const page = await this.ensure()
    await page.keyboard.type(text, { delay: 15 })
    return `typed ${text.length} chars`
  }

  async press(key: string): Promise<string> {
    const page = await this.ensure()
    await page.keyboard.press(key)
    return `pressed ${key}`
  }

  async screenshot(): Promise<Buffer> {
    const page = await this.ensure()
    return page.screenshot({ type: "png" })
  }

  async state(): Promise<string> {
    const page = await this.ensure()
    return `${page.url()} - ${await page.title()}`
  }

  async close(): Promise<void> {
    await this.context?.close()
    this.context = undefined
    this.page = undefined
  }
}

export function defaultProfileDir(): string {
  return join(process.env.SENTIENCE_HOME ?? join(homedir(), ".sentience"), "chrome-profile")
}
