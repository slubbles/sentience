const fs = require("fs");
const os = require("os");
const path = require("path");
const key = fs.readFileSync(path.join(os.homedir(), ".config", "opencode", ".phonic-key"), "utf8").trim();

async function main() {
  const tok = await fetch("https://api.phonic.ai/v1/auth/session_token", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl_seconds: 60 }),
  });
  console.log("session_token status", tok.status);
  if (tok.ok) {
    const j = await tok.json();
    console.log("token fields", Object.keys(j).join(","), "expires", j.expires_at);
  } else {
    console.log("body", (await tok.text()).slice(0, 200));
  }

  const agents = await fetch("https://api.phonic.ai/v1/agents", {
    headers: { Authorization: "Bearer " + key },
  });
  console.log("agents status", agents.status);
  if (agents.ok) {
    const j = await agents.json();
    const list = Array.isArray(j) ? j : j.agents || j.data || [];
    console.log("agent count", list.length);
    for (const a of list.slice(0, 10)) console.log("-", a.id || a.agent_id, "|", a.name);
  } else {
    console.log("body", (await agents.text()).slice(0, 200));
  }
}
main().catch((e) => console.log("error", e.message));
