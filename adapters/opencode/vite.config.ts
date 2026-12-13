import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

// The GUI bundle must only require the modules OpenCode shares with plugin
// windows. Sentience core (and the Node-only browser hands) runs on the
// plugin server and is reached over the sentience RPC, so nothing here needs
// to stay external.
export default defineConfig({
  plugins: [gui()],
})
