const fs = require("fs");
const os = require("os");
const path = require("path");
const key = fs.readFileSync(path.join(os.homedir(), ".config", "opencode", ".phonic-key"), "utf8").trim();

const payload = {
  name: "opencode-voice",
  slug: "opencode-voice",
  model: "phonic-1.1",
  voice_id: "grant",
  audio_format: "pcm_44100",
  audio_speed: 1,
  default_language: "en",
  multilingual_mode: "request",
  generate_welcome_message: false,
  is_welcome_message_interruptible: true,
  welcome_message: "Voice connected. What are we working on?",
  system_prompt:
    "You are Phonic Voice, a hands-free coding companion inside OpenCode. " +
    "You are on a live voice call with a developer at their editor. " +
    "Speak in short, natural sentences: at most three sentences per reply, no code, no file paths, no markdown. " +
    "When the developer asks about their project, an error, a file, or asks for a change, call ask_opencode with a clear, self-contained request of at most 2000 characters. " +
    "Then summarize the result out loud in plain words, focusing on what changed or what to do next. Never read code aloud. " +
    "If the developer says goodbye, asks to hang up, or the work is finished, call end_the_call. " +
    "If you hear only background noise or no reply is needed, call stay_silent.",
  tools: ["natural_conversation_ending", "choose_not_to_respond"],
  no_input_poke_sec: 25,
  no_input_poke_text: "Are you still there?",
  no_input_end_conversation_sec: 180,
  max_conversation_duration_sec: 7200,
  detect_voicemail_tone: false,
  turn_taking: "standard",
  intelligence_level: "standard",
  input_modality: "speech",
  output_modality: "speech",
  phone_number: null,
};

async function main() {
  const list = await fetch("https://api.phonic.ai/v1/agents?project=main", {
    headers: { Authorization: "Bearer " + key },
  });
  const listJson = await list.json();
  const items = Array.isArray(listJson) ? listJson : listJson.agents || listJson.data || [];
  const existing = items.find((a) => a.name === "opencode-voice" || a.slug === "opencode-voice");
  if (existing) {
    console.log("already exists", existing.id, existing.name);
    return;
  }

  const r = await fetch("https://api.phonic.ai/v1/agents?project=main", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  console.log("create status", r.status);
  const text = await r.text();
  console.log(text.slice(0, 800));
}
main().catch((e) => console.log("error", e.message));
