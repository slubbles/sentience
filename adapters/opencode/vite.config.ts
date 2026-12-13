import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

// The GUI bundle reaches the Sentience core voice tools, which lazily load
// the Node-only browser hands (playwright-core). Keep playwright-core (and
// its optional kerberos peer) external: the bundle must not try to resolve
// or embed them, and the lazy import stays a runtime load that fails
// politely where Node is unavailable.
export default defineConfig({
  plugins: [gui()],
  build: {
    rollupOptions: {
      external: ["playwright-core", "kerberos"],
    },
  },
})
