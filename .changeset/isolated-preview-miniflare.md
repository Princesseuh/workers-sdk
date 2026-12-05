---
"@cloudflare/vite-plugin": patch
---

Fix preview servers in the same process sharing one Miniflare instance

Each preview server now uses its own Miniflare instance, so closing one no longer stops the others. Dev servers still share an instance, which lets it survive server restarts.
