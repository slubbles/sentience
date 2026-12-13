import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { SessionLog } from "../src/core/log.js"
import { ingestDir, ingestGit, ingestNotion, ingestTranscripts } from "../src/core/ingest.js"

const execFileAsync = promisify(execFile)

async function tempRoot(): Promise<{ base: string; logRoot: string }> {
  const base = await mkdtemp(join(tmpdir(), "sentience-ingest-test-"))
  return { base, logRoot: join(base, "home") }
}

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repo, ...args])
  return stdout
}

async function makeRepo(base: string): Promise<string> {
  const repo = join(base, "repo")
  await mkdir(repo, { recursive: true })
  await execFileAsync("git", ["init", "-q", repo])
  await git(repo, ["config", "user.name", "Test User"])
  await git(repo, ["config", "user.email", "test@example.com"])
  const commits: [string, string][] = [
    ["first commit subject", "alpha line one\n"],
    ["second commit subject", "beta line two\n"],
    ["third commit subject", "gamma line three\n"],
  ]
  for (let i = 0; i < commits.length; i += 1) {
    const [subject, content] = commits[i]
    await writeFile(join(repo, `file${i}.txt`), content)
    await git(repo, ["add", "."])
    await git(repo, ["commit", "-q", "-m", subject])
  }
  return repo
}

test("git ingest imports real commits oldest-first with hash, subject and diff", async () => {
  const { base, logRoot } = await tempRoot()
  const repo = await makeRepo(base)
  const log = await SessionLog.open(logRoot, "git-test")
  const result = await ingestGit(log, repo)
  assert.equal(result.entriesAdded, 3)
  assert.equal(result.bySource.git.entries, 3)
  assert.ok(result.tokensAdded > 0)
  assert.ok(result.totalTokensEst > 0)
  const texts = log.all().map((e) => e.text)
  assert.match(texts[0], /commit [0-9a-f]{40}/)
  assert.match(texts[0], /first commit subject/)
  assert.match(texts[0], /alpha line one/)
  assert.match(texts[1], /second commit subject/)
  assert.match(texts[2], /third commit subject/)
  assert.match(texts[2], /gamma line three/)
  for (const entry of log.all()) {
    assert.equal(entry.source, "git")
    assert.ok(entry.refs?.[0])
  }
})

test("git ingest honors --max-commits and --max-tokens", async () => {
  const { base, logRoot } = await tempRoot()
  const repo = await makeRepo(base)

  const logA = await SessionLog.open(logRoot, "git-max-commits")
  const limited = await ingestGit(logA, repo, { maxCommits: 2 })
  assert.equal(limited.entriesAdded, 2)
  const subjects = logA.all().map((e) => e.text)
  assert.ok(subjects.some((t) => t.includes("second commit subject")))
  assert.ok(subjects.some((t) => t.includes("third commit subject")))
  assert.ok(!subjects.some((t) => t.includes("first commit subject")))

  const logB = await SessionLog.open(logRoot, "git-max-tokens")
  const budgeted = await ingestGit(logB, repo, { maxTokens: 5 })
  assert.equal(budgeted.entriesAdded, 1, "first entry writes past a tiny budget, later ones stop")
  assert.equal(budgeted.budgetReached, true)
})

test("dir ingest imports normal files and strictly skips secrets, binaries and junk dirs", async () => {
  const { base, logRoot } = await tempRoot()
  const dir = join(base, "notes")
  await mkdir(join(dir, "node_modules"), { recursive: true })
  await mkdir(join(dir, ".git"), { recursive: true })
  await mkdir(join(dir, "dist"), { recursive: true })
  await writeFile(join(dir, "readme.md"), "# Project notes\nhello from markdown\n")
  await writeFile(join(dir, "data.csv"), "name,value\nalpha,1\n")
  await writeFile(join(dir, "code.ts"), "export const answer = 42\n")
  await writeFile(join(dir, ".env"), "TOPSECRET_ENV_VALUE=1\n")
  await writeFile(join(dir, ".env.local"), "TOPSECRET_ENV_LOCAL_VALUE=1\n")
  await writeFile(join(dir, "key.pem"), "TOPSECRET_PEM_VALUE\n")
  await writeFile(join(dir, "secret-notes.md"), "TOPSECRET_NOTES_VALUE\n")
  await writeFile(join(dir, "auth.json"), '{"token":"TOPSECRET_AUTH_VALUE"}\n')
  await writeFile(join(dir, "node_modules", "x.js"), "TOPSECRET_NODE_MODULES\n")
  await writeFile(join(dir, ".git", "config"), "TOPSECRET_GIT_CONFIG\n")
  await writeFile(join(dir, "dist", "bundle.js"), "TOPSECRET_DIST\n")
  await writeFile(join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  await writeFile(join(dir, "blob.bin"), Buffer.from([1, 0, 2, 0, 3]))

  const outside = join(base, "outside.txt")
  await writeFile(outside, "TOPSECRET_ESCAPING_SYMLINK\n")
  try {
    await symlink(outside, join(dir, "escaping-link.txt"))
  } catch (error) {
    // Windows without admin rights or Developer Mode cannot create symlinks.
    // Everywhere else (and when elevated) the symlink is still created and checked.
    const code = (error as NodeJS.ErrnoException).code
    if (!(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))) throw error
  }

  const log = await SessionLog.open(logRoot, "dir-test")
  const result = await ingestDir(log, dir)
  const joined = log.all().map((e) => e.text).join("\n---\n")
  assert.match(joined, /hello from markdown/)
  assert.match(joined, /alpha,1|name,value/)
  assert.match(joined, /export const answer = 42/)
  assert.match(joined, /File: readme\.md/)
  assert.ok(!joined.includes("TOPSECRET"), "no secret or skipped content leaked into the log")
  assert.equal(result.bySource.dir.entries, log.all().length)
  assert.ok(log.all().length >= 3)
  for (const entry of log.all()) assert.ok(entry.refs?.[0], "relative path recorded in refs")
})

test("dir ingest chunks very large files into part i/n entries", async () => {
  const { base, logRoot } = await tempRoot()
  const dir = join(base, "big")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "big.md"), "line of real-ish notes\n".repeat(4000))
  const log = await SessionLog.open(logRoot, "dir-big")
  const result = await ingestDir(log, dir)
  assert.ok(result.entriesAdded >= 2, `expected chunking, got ${result.entriesAdded}`)
  assert.match(log.all()[0].text, /part 1\//)
})

test("transcripts ingest extracts user/assistant turns from string and array content", async () => {
  const { base, logRoot } = await tempRoot()
  const file = join(base, "chat.jsonl")
  const lines = [
    JSON.stringify({ role: "system", content: "SYSTEM_PROMPT_SHOULD_BE_SKIPPED" }),
    JSON.stringify({ role: "user", content: "hello from the user" }),
    JSON.stringify({ role: "assistant", content: [{ type: "text", text: "hello from the assistant" }, { type: "text", text: "second part" }] }),
    JSON.stringify({ role: "tool", content: "TOOL_NOISE_SHOULD_BE_SKIPPED" }),
    JSON.stringify({ role: "user", content: "" }),
    JSON.stringify({ messages: [{ role: "user", content: "nested user turn" }, { role: "assistant", content: "nested assistant turn" }] }),
  ]
  await writeFile(file, lines.join("\n") + "\n")

  const log = await SessionLog.open(logRoot, "transcripts-test")
  const result = await ingestTranscripts(log, file)
  const joined = log.all().map((e) => e.text).join("\n")
  assert.match(joined, /hello from the user/)
  assert.match(joined, /hello from the assistant/)
  assert.match(joined, /second part/)
  assert.match(joined, /nested user turn/)
  assert.match(joined, /nested assistant turn/)
  assert.ok(!joined.includes("SYSTEM_PROMPT_SHOULD_BE_SKIPPED"))
  assert.ok(!joined.includes("TOOL_NOISE_SHOULD_BE_SKIPPED"))
  assert.equal(log.all().filter((e) => e.kind === "user").length, 2)
  assert.equal(result.bySource.transcripts.entries, log.all().length)
})

test("transcripts ingest keeps plain text files as-is", async () => {
  const { base, logRoot } = await tempRoot()
  const file = join(base, "plain.txt")
  await writeFile(file, "plain transcript line one\nplain transcript line two\n")
  const log = await SessionLog.open(logRoot, "transcripts-plain")
  await ingestTranscripts(log, file)
  assert.match(log.all().map((e) => e.text).join("\n"), /plain transcript line one/)
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

test("notion ingest paginates search, reads blocks recursively", async () => {
  const { logRoot } = await tempRoot()
  const calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = []
  const page = (id: string, title: string, url: string) => ({
    id,
    url,
    properties: { title: { type: "title", title: [{ plain_text: title }] } },
  })
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url: u, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body })
    if (u.endsWith("/v1/search")) {
      if (!body.start_cursor) {
        return jsonResponse({ results: [page("page-1", "First Page", "https://www.notion.so/first")], has_more: true, next_cursor: "cursor-2" })
      }
      return jsonResponse({ results: [page("page-2", "Second Page", "https://www.notion.so/second")], has_more: false, next_cursor: null })
    }
    if (u.includes("/blocks/page-1/children")) {
      return jsonResponse({
        results: [
          { type: "heading_1", heading_1: { rich_text: [{ plain_text: "Heading One" }] } },
          { type: "paragraph", paragraph: { rich_text: [{ plain_text: "First page body text" }] } },
          { id: "block-child", type: "toggle", has_children: true, toggle: { rich_text: [{ plain_text: "toggle parent" }] } },
        ],
        has_more: false,
        next_cursor: null,
      })
    }
    if (u.includes("/blocks/block-child/children")) {
      return jsonResponse({
        results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "nested child text" }] } }],
        has_more: false,
        next_cursor: null,
      })
    }
    if (u.includes("/blocks/page-2/children")) {
      return jsonResponse({
        results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Second page body text" }] } }],
        has_more: false,
        next_cursor: null,
      })
    }
    return jsonResponse({ message: "unexpected url" }, 404)
  }) as typeof fetch

  const log = await SessionLog.open(logRoot, "notion-test")
  const result = await ingestNotion(log, { notionToken: "secret-token", fetch: fetchFn, sleep: async () => {} })
  assert.equal(result.entriesAdded, 2)
  assert.equal(result.bySource.notion.entries, 2)
  const joined = log.all().map((e) => e.text).join("\n")
  assert.match(joined, /First Page/)
  assert.match(joined, /https:\/\/www\.notion\.so\/first/)
  assert.match(joined, /First page body text/)
  assert.match(joined, /nested child text/)
  assert.match(joined, /Second Page/)
  assert.match(joined, /Second page body text/)
  assert.ok(calls.length >= 4)
  assert.ok(calls[0].url.endsWith("/v1/search"))
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].headers.Authorization, "Bearer secret-token")
  assert.equal(calls[0].headers["Notion-Version"], "2022-06-28")
  assert.equal(calls[0].body.filter.value, "page")
})

test("notion ingest without a token fails cleanly with a helpful message", async () => {
  const { logRoot } = await tempRoot()
  const log = await SessionLog.open(logRoot, "notion-notoken")
  const saved = process.env.NOTION_API_KEY
  delete process.env.NOTION_API_KEY
  try {
    await assert.rejects(() => ingestNotion(log, { notionToken: "" }), /NOTION_API_KEY is not set/)
  } finally {
    if (saved !== undefined) process.env.NOTION_API_KEY = saved
  }
  assert.equal(log.all().length, 0)
})
