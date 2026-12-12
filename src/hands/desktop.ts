import { execFile } from "node:child_process"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { requirePermission, settingsDir } from "./permissions.js"

/**
 * Windows desktop hands: click, type, press/hold keys, scroll, focus a window,
 * screenshot. This is the one OS-specific file on purpose (locked decision 10):
 * a Mac port replaces this module, not the callers.
 *
 * Implementation is stock PowerShell + WinForms/user32 - no native dependency
 * to install. Text reaches the script through an environment variable, never
 * interpolated, so quotes and unicode in typed text cannot break out.
 */

export type DesktopRunner = (script: string, env?: Record<string, string>) => Promise<string>

export interface DesktopOptions {
  /** Injectable for tests; defaults to powershell.exe on Windows. */
  runner?: DesktopRunner
  platform?: string
}

export type MouseButton = "left" | "right" | "middle"

const TEXT_ENV = "SENTIENCE_DESKTOP_TEXT"
const TITLE_ENV = "SENTIENCE_DESKTOP_TITLE"
const SHOT_ENV = "SENTIENCE_DESKTOP_SHOT"

function assertValidPoint(x: number, y: number): void {
  for (const [name, value] of [["x", x], ["y", y]] as const) {
    if (!Number.isInteger(value) || value < 0 || value > 32_767) {
      throw new Error(`invalid ${name} coordinate: ${value} (want an integer >= 0)`)
    }
  }
}

const NAMED_KEYS: Record<string, string> = {
  enter: "{ENTER}",
  tab: "{TAB}",
  esc: "{ESC}",
  escape: "{ESC}",
  space: " ",
  backspace: "{BACKSPACE}",
  delete: "{DELETE}",
  del: "{DELETE}",
  insert: "{INSERT}",
  up: "{UP}",
  down: "{DOWN}",
  left: "{LEFT}",
  right: "{RIGHT}",
  home: "{HOME}",
  end: "{END}",
  pageup: "{PGUP}",
  pagedown: "{PGDN}",
}

/** Escape one character for .NET SendKeys (braces are self-escaping). */
export function escapeSendKeysChar(char: string): string {
  if (char === "{") return "{{}"
  if (char === "}") return "{}}"
  if ("+^%~()[]".includes(char)) return `{${char}}`
  return char
}

function sendKeysForBase(base: string, original: string): string {
  if (base.length === 1) return escapeSendKeysChar(base)
  const named = NAMED_KEYS[base] ?? (/^f([1-9]|1[0-2])$/.test(base) ? `{${base.toUpperCase()}}` : undefined)
  if (named !== undefined) return named
  throw new Error(`unknown key "${original}" (try Enter, Tab, Esc, F5, or a chord like ctrl+a)`)
}

/** "ctrl+a" / "alt+tab" / "F5" -> a .NET SendKeys string. Pure, so it is testable. */
export function keyToSendKeys(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length === 1) return escapeSendKeysChar(trimmed)
  const parts = trimmed.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error("empty key")
  const base = parts[parts.length - 1]
  let prefix = ""
  for (const mod of parts.slice(0, -1)) {
    if (mod === "ctrl" || mod === "control") prefix += "^"
    else if (mod === "alt") prefix += "%"
    else if (mod === "shift") prefix += "+"
    else if (mod === "win" || mod === "meta" || mod === "windows") {
      throw new Error("the Windows key cannot be sent with SendKeys; focus the window or use an app shortcut instead")
    } else {
      throw new Error(`unknown modifier "${mod}" in "${key}" (use ctrl, alt or shift)`)
    }
  }
  return prefix + sendKeysForBase(base, key)
}

const VK_NAMED: Record<string, number> = {
  enter: 0x0d,
  tab: 0x09,
  esc: 0x1b,
  escape: 0x1b,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  shift: 0x10,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
}

/** Virtual-key code for holding a single key down. Chords are press(), not hold(). */
export function vkCodeForKey(key: string): number {
  const trimmed = key.trim().toLowerCase()
  if (trimmed.length === 1) {
    const code = trimmed.charCodeAt(0)
    if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90)) return code - 32
    if (code >= 48 && code <= 57) return code
    throw new Error(`cannot hold "${key}"; hold supports letters, digits and named keys`)
  }
  const named = VK_NAMED[trimmed] ?? (/^f([1-9]|1[0-2])$/.test(trimmed) ? 0x70 + Number(trimmed.slice(1)) - 1 : undefined)
  if (named === undefined) throw new Error(`cannot hold "${key}"; hold one named key (e.g. Enter, F5, shift)`)
  return named
}

const USER32 = [
  "Add-Type -TypeDefinition @\"",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class SentienceUser32 {",
  "  [DllImport(\"user32.dll\")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);",
  "  [DllImport(\"user32.dll\")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);",
  "}",
  "\"@",
].join("\n")

export function buildClickScript(x: number, y: number, button: MouseButton = "left", dbl = false): string {
  assertValidPoint(x, y)
  const [down, up] = { left: [0x0002, 0x0004], right: [0x0008, 0x0010], middle: [0x0020, 0x0040] }[button]
  const click = [
    `[SentienceUser32]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero)`,
    `[SentienceUser32]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero)`,
  ]
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    USER32,
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})`,
    ...(dbl ? [...click, "Start-Sleep -Milliseconds 80", ...click] : click),
  ].join("\n")
}

export function buildScrollScript(x: number, y: number, notches: number): string {
  assertValidPoint(x, y)
  if (!Number.isInteger(notches) || notches === 0 || Math.abs(notches) > 100) {
    throw new Error(`invalid scroll delta: ${notches} (want a non-zero integer, |delta| <= 100)`)
  }
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    USER32,
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})`,
    `[SentienceUser32]::mouse_event(0x0800, 0, 0, ${notches * 120}, [UIntPtr]::Zero)`,
  ].join("\n")
}

/**
 * Typing goes through the clipboard (paste), not SendKeys character by
 * character: arbitrary unicode and long text survive, and the previous
 * clipboard text is restored afterwards.
 */
export function buildTypeScript(): string {
  return [
    "$prev = $null",
    "try { $prev = Get-Clipboard -Raw } catch {}",
    "try {",
    `  Set-Clipboard -Value $env:${TEXT_ENV}`,
    "  Add-Type -AssemblyName System.Windows.Forms",
    '  [System.Windows.Forms.SendKeys]::SendWait("^v")',
    "  Start-Sleep -Milliseconds 80",
    "} finally {",
    "  if ($null -ne $prev) { try { Set-Clipboard -Value $prev } catch {} }",
    "}",
  ].join("\n")
}

export function buildPressScript(key: string): string {
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    `[System.Windows.Forms.SendKeys]::SendWait("${keyToSendKeys(key)}")`,
  ].join("\n")
}

export function buildHoldScript(key: string, ms: number): string {
  if (!Number.isInteger(ms) || ms <= 0 || ms > 60_000) {
    throw new Error(`invalid hold duration: ${ms}ms (want 1..60000)`)
  }
  const vk = vkCodeForKey(key)
  return [
    USER32,
    `[SentienceUser32]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)`,
    `Start-Sleep -Milliseconds ${ms}`,
    "[SentienceUser32]::keybd_event(" + `${vk}, 0, 0x0002, [UIntPtr]::Zero)`,
  ].join("\n")
}

export function buildFocusScript(): string {
  return [
    `$p = Get-Process | Where-Object { $_.MainWindowTitle -like "*$env:${TITLE_ENV}*" } | Select-Object -First 1`,
    `if (-not $p) { throw "no window title matched: $env:${TITLE_ENV}" }`,
    "$sh = New-Object -ComObject WScript.Shell",
    "$sh.AppActivate($p.MainWindowTitle) | Out-Null",
    "Start-Sleep -Milliseconds 120",
  ].join("\n")
}

export function buildScreenshotScript(): string {
  return [
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
    "$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen",
    "$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bmp.Size)",
    `$bmp.Save($env:${SHOT_ENV}, [System.Drawing.Imaging.ImageFormat]::Png)`,
    "$g.Dispose()",
    "$bmp.Dispose()",
  ].join("\n")
}

function powershellRunner(script: string, env?: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`desktop action failed: ${(stderr || err.message).trim()}`))
        else resolve(stdout.trim())
      },
    )
  })
}

export class DesktopHands {
  private readonly runner?: DesktopRunner
  private readonly platform: string

  constructor(opts: DesktopOptions = {}) {
    this.runner = opts.runner
    this.platform = opts.platform ?? process.platform
  }

  private async run(script: string, env?: Record<string, string>): Promise<string> {
    if (!this.runner && this.platform !== "win32") {
      throw new Error(`desktop hands are Windows-only (this is ${this.platform}); the browser hands work everywhere`)
    }
    await requirePermission("desktopControl")
    return (this.runner ?? powershellRunner)(script, env)
  }

  async click(x: number, y: number, opts: { button?: MouseButton; double?: boolean } = {}): Promise<string> {
    await this.run(buildClickScript(x, y, opts.button ?? "left", opts.double ?? false))
    return `${opts.double ? "double clicked" : "clicked"} (${x}, ${y})`
  }

  async scroll(x: number, y: number, notches: number): Promise<string> {
    await this.run(buildScrollScript(x, y, notches))
    return `scrolled ${notches} at (${x}, ${y})`
  }

  async type(text: string): Promise<string> {
    if (!text) throw new Error("nothing to type")
    await this.run(buildTypeScript(), { [TEXT_ENV]: text })
    return `typed ${text.length} chars`
  }

  async press(key: string): Promise<string> {
    await this.run(buildPressScript(key))
    return `pressed ${key}`
  }

  async holdKey(key: string, ms = 1_000): Promise<string> {
    await this.run(buildHoldScript(key, ms))
    return `held ${key} for ${ms}ms`
  }

  async focusWindow(titleSubstring: string): Promise<string> {
    const needle = titleSubstring.trim()
    if (!needle) throw new Error("empty window title")
    // Escape PowerShell -like wildcards so the match stays a plain substring.
    const escaped = needle.replace(/([*?[\]])/g, "`$1")
    await this.run(buildFocusScript(), { [TITLE_ENV]: escaped })
    return `focused window matching "${needle}"`
  }

  async screenshot(): Promise<Buffer> {
    const dir = join(settingsDir(), "shots")
    await mkdir(dir, { recursive: true })
    const path = join(dir, `desktop-${process.pid}-${Date.now()}.png`)
    await this.run(buildScreenshotScript(), { [SHOT_ENV]: path })
    try {
      return await readFile(path)
    } finally {
      await rm(path, { force: true }).catch(() => {})
    }
  }
}
