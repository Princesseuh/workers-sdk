---
"@cloudflare/vite-plugin": minor
---

Add `experimental.sharedPreviewStorage` to share local storage between preview servers

Several `vite preview` servers using the same persisted state, for example when prerendering in parallel, can now read and write the same local KV, D1, R2 and other resources supported by Miniflare's shared storage. Previously, the servers failed to start with a `SQLITE_BUSY` error.

```ts
cloudflare({
	experimental: { sharedPreviewStorage: true },
});
```
