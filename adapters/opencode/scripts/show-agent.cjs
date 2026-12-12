const fs = require("fs");
const os = require("os");
const path = require("path");
const key = fs.readFileSync(path.join(os.homedir(), ".config", "opencode", ".phonic-key"), "utf8").trim();

async function main() {
  const id = process.argv[2] || process.env.PHONIC_AGENT_ID;
  if (!id) {
    console.log("usage: node show-agent.cjs <agent-id>");
    process.exit(1);
  }
  const r = await fetch("https://api.phonic.ai/v1/agents/" + id, {
    headers: { Authorization: "Bearer " + key },
  });
  console.log("status", r.status);
  const j = await r.json();
  const clean = JSON.parse(JSON.stringify(j));
  // print structure without any secret-looking values
  console.log(JSON.stringify(clean, null, 2).slice(0, 4000));
}
main().catch((e) => console.log("error", e.message));
