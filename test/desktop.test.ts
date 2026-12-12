import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  DesktopHands,
  buildClickScript,
  keyToSendKeys,
  vkCodeForKey,
  type DesktopRunner,
} from "../src/hands/desktop.js"

interface Call {
  script: string
  env?: Record<string, string>
}

function recorder(onCall?: (call: Call) => void | Promise<void>): { runner: DesktopRunner; calls: Call[] } {
  const calls: Call[] = []
  const runner: DesktopRunner = async (script, env) => {
    const call = { script, env }
    calls.push(call)
    await onCall?.(call)
    return ""
  }
  return { runner, calls }
}

async function withHome(
  settings: Record<string, string> | null,
  run: (home: string) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "sentience-test-"))
  const prev = process.env.SENTIENCE_HOME
  process.env.SENTIENCE_HOME = home
  try {
    if (settings) await writeFile(join(home, "settings.json"), JSON.stringify(settings), "utf8")
    await run(home)
  } finally {
    if (prev === undefined) delete process.env.SENTIENCE_HOME
    else process.env.SENTIENCE_HOME = prev
    await rm(home, { recursive: true, force: true })
  }
}

const always = { desktopControl: "always" }

test("keyToSendKeys maps chords, named keys and escapes", () => {
  assert.equal(keyToSendKeys("Enter"), "{ENTER}")
  assert.equal(keyToSendKeys("ctrl+a"), "^a")
  assert.equal(keyToSendKeys("Control+A"), "^a")
  assert.equal(keyToSendKeys("alt+tab"), "%{TAB}")
  assert.equal(keyToSendKeys("shift+F5"), "+{F5}")
  assert.equal(keyToSendKeys("a"), "a")
  assert.equal(keyToSendKeys("+"), "{+}")
  assert.equal(keyToSendKeys("{"), "{{}")
  assert.equal(keyToSendKeys("}"), "{}}")
})

test("keyToSendKeys refuses the Windows key and unknown names", () => {
  assert.throws(() => keyToSendKeys("win+r"), /Windows key/)
  assert.throws(() => keyToSendKeys("hyperdrive"), /unknown key/)
  assert.throws(() => keyToSendKeys("meta+space"), /Windows key/)
  assert.throws(() => keyToSendKeys(""), /empty key/)
})

test("vkCodeForKey gives virtual-key codes for single keys only", () => {
  assert.equal(vkCodeForKey("a"), 65)
  assert.equal(vkCodeForKey("7"), 55)
  assert.equal(vkCodeForKey("Enter"), 0x0d)
  assert.equal(vkCodeForKey("F5"), 0x74)
  assert.equal(vkCodeForKey("shift"), 0x10)
  assert.throws(() => vkCodeForKey("ctrl+a"), /cannot hold/)
})

test("buildClickScript validates the point and buttons", () => {
  assert.match(buildClickScript(10, 20), /Point\(10, 20\)/)
  assert.match(buildClickScript(10, 20, "right"), /mouse_event\(8,/)
  assert.throws(() => buildClickScript(-1, 20), /invalid x/)
  assert.throws(() => buildClickScript(10, Number.NaN), /invalid y/)
})

test("click, type, press and hold reach the runner with safe scripts", async () => {
  await withHome(always, async () => {
    const { runner, calls } = recorder()
    const hands = new DesktopHands({ runner })

    assert.equal(await hands.click(100, 200), "clicked (100, 200)")
    assert.match(calls[0].script, /Point\(100, 200\)/)

    const text = 'café "quoted" $HOME `tick`'
    assert.equal(await hands.type(text), `typed ${text.length} chars`)
    // The text itself is never interpolated into the script; it rides in env.
    assert.equal(calls[1].env?.SENTIENCE_DESKTOP_TEXT, text)
    assert.ok(!calls[1].script.includes("café"))
    assert.match(calls[1].script, /Set-Clipboard/)
    assert.match(calls[1].script, /SendWait\("\^v"\)/)

    assert.equal(await hands.press("ctrl+a"), "pressed ctrl+a")
    assert.match(calls[2].script, /SendWait\("\^a"\)/)

    assert.equal(await hands.holdKey("shift", 250), "held shift for 250ms")
    assert.match(calls[3].script, /keybd_event\(16, 0, 0,/)
    assert.match(calls[3].script, /Start-Sleep -Milliseconds 250/)

    assert.equal(await hands.scroll(5, 5, -3), "scrolled -3 at (5, 5)")
    assert.match(calls[4].script, /mouse_event\(0x0800, 0, 0, -360,/)
  })
})

test("invalid actions are refused before anything runs", async () => {
  await withHome(always, async () => {
    const { runner, calls } = recorder()
    const hands = new DesktopHands({ runner })
    await assert.rejects(hands.click(-5, 0), /invalid x/)
    await assert.rejects(hands.type(""), /nothing to type/)
    await assert.rejects(hands.press("win+r"), /Windows key/)
    await assert.rejects(hands.scroll(0, 0, 0), /invalid scroll/)
    await assert.rejects(hands.focusWindow("  "), /empty window title/)
    assert.equal(calls.length, 0)
  })
})

test("desktop permission gate: ask refuses, off refuses, nothing runs", async () => {
  await withHome(null, async () => {
    const { runner, calls } = recorder()
    await assert.rejects(new DesktopHands({ runner }).click(1, 1), /needs permission/)
    assert.equal(calls.length, 0)
  })
  await withHome({ desktopControl: "off" }, async () => {
    const { runner, calls } = recorder()
    await assert.rejects(new DesktopHands({ runner }).click(1, 1), /is off/)
    assert.equal(calls.length, 0)
  })
})

test("focusWindow passes the title via env, wildcards escaped", async () => {
  await withHome(always, async () => {
    const { runner, calls } = recorder()
    const hands = new DesktopHands({ runner })
    assert.equal(await hands.focusWindow("my [app]*"), 'focused window matching "my [app]*"')
    assert.equal(calls[0].env?.SENTIENCE_DESKTOP_TITLE, "my `[app`]`*")
    assert.match(calls[0].script, /AppActivate/)
  })
})

test("screenshot returns the PNG the script wrote", async () => {
  await withHome(always, async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const { runner } = recorder(async (call) => {
      await writeFile(call.env!.SENTIENCE_DESKTOP_SHOT, png)
    })
    const shot = await new DesktopHands({ runner }).screenshot()
    assert.deepEqual(shot, png)
  })
})

test("without a runner, non-Windows is refused plainly", async () => {
  await withHome(always, async () => {
    const hands = new DesktopHands({ platform: "darwin" })
    await assert.rejects(hands.click(1, 1), /Windows-only/)
  })
})
