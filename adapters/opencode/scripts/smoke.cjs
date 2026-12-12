const fs = require("fs");
const os = require("os");
const path = require("path");
const key = fs.readFileSync(path.join(os.homedir(), ".config", "opencode", ".phonic-key"), "utf8").trim();

async function main() {
  const tok = await fetch("https://api.phonic.ai/v1/auth/session_token", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl_seconds: 300 }),
  });
  const { session_token } = await tok.json();
  console.log("token ok");

  const ws = new WebSocket("wss://api.phonic.ai/v1/sts/ws?session_token=" + session_token);
  let audioChunks = 0;
  let text = "";
  let started = false;
  const tools = [
    ["ask_opencode", { text: { type: "string" } }, ["text"]],
    ["stay_silent", {}, []],
    ["end_the_call", {}, []],
  ].map(([name, properties, required]) => ({
    type: "custom_websocket",
    execution_mode: "sync",
    tool_call_output_timeout_ms: 120000,
    tool_schema: {
      type: "function",
      function: {
        name,
        description: name,
        parameters: { type: "object", properties, required, additionalProperties: false },
        strict: true,
      },
    },
  }));

  const timer = setTimeout(() => {
    console.log("timeout; closing");
    ws.close(1000, "test done");
  }, 20000);

  ws.addEventListener("open", () => {
    console.log("socket open");
    ws.send(
      JSON.stringify({
        type: "config",
        agent: "opencode-voice",
        project: "main",
        input_format: "pcm_16000",
        output_format: "pcm_16000",
        generate_welcome_message: false,
        tools,
      }),
    );
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const type = msg.type;
    if (type === "audio_chunk") {
      audioChunks++;
      if (msg.text) text += msg.text;
      return;
    }
    console.log("event", type, msg.text ? JSON.stringify(msg.text).slice(0, 120) : "");
    if (type === "ready_to_start_conversation" && !started) {
      started = true;
      ws.send(
        JSON.stringify({
          type: "generate_reply",
          user_message: "Say hello and tell me you are ready, in one short sentence.",
        }),
      );
      console.log("sent generate_reply");
    }
    if (type === "tool_call") {
      console.log("tool_call", msg.tool_name, JSON.stringify(msg.parameters));
      ws.send(
        JSON.stringify({
          type: "tool_call_output",
          tool_call_id: msg.tool_call_id,
          output: { ok: true },
        }),
      );
    }
    if (type === "assistant_finished_speaking") {
      console.log("spoken text:", JSON.stringify(text));
      clearTimeout(timer);
      setTimeout(() => ws.close(1000, "test done"), 500);
    }
  });

  ws.addEventListener("close", (e) => {
    clearTimeout(timer);
    console.log("closed", e.code, e.reason, "audio chunks", audioChunks);
    process.exit(0);
  });

  ws.addEventListener("error", (e) => {
    console.log("socket error", e.message || e.type);
  });
}

main().catch((e) => {
  console.log("error", e.message);
  process.exit(1);
});
