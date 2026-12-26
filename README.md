# Beam
Browser-to-browser file transfer. React app (`web/`) on GitHub Pages; signaling Worker (`signal/`) on Cloudflare. Files travel over a DTLS-encrypted WebRTC DataChannel, never through the Worker. The receiver checks size and SHA-256.

## Local development
`cd signal && npm install && npm run dev`, then `cd web && npm install && npm run dev`.
Camera and storage features need HTTPS or localhost, so test phones against a deployed copy.

## Deploy
1. Push to GitHub. Set Pages source to "GitHub Actions".
2. Add secret `CLOUDFLARE_API_TOKEN` (Workers edit permission).
3. Run `npx wrangler deploy` once in `signal/` to learn the URL; set repository variable `VITE_SIGNAL_URL=wss://beam-signal.<you>.workers.dev`.
4. Recommended: add `ALLOWED_ORIGIN = "https://<you>.github.io"` under `[vars]` in `wrangler.toml`.

## TURN (optional)
Without TURN, some networks (strict NAT, some mobile carriers, corporate firewalls) cannot connect.
Run coturn with `use-auth-secret`, then `npx wrangler secret put TURN_SECRET` and `TURN_URL` (comma-separated `turn:`/`turns:` URLs). Hosted TURN with a different credential API needs a change to `ice()`. A relay usually costs money.

## Limits
- No app-imposed size limit, but browser storage quota, memory and battery apply. Received files are staged in browser storage, or in memory where that is unsupported (large files may crash the tab). Saving can need twice the file size.
- iOS suspends background tabs: keep Safari in front. Photo pickers on iOS may convert HEIC or video before the page sees it; pick from the Files app to keep originals.
- No resume. Retry restarts unfinished files. A batch needs one Accept and streams file after file. "Save all" uses the share sheet on iPhone and iPad; elsewhere the browser may ask you to allow multiple downloads.
- Staged files stay in this site's browser storage until you clear site data.
- Cloudflare free-tier quotas change; check the current Workers and Durable Objects limits. Rate limit: 20 connection attempts per minute per IP.

## Troubleshooting
- "Could not pair": new code, check `VITE_SIGNAL_URL` and `ALLOWED_ORIGIN`.
- "Connection failed": try another network or configure TURN.

## Manual test checklist (not yet run)
Android, iPhone and Windows in both directions; same and different networks; a multi-GB video; many files; duplicate names; cancel; drop the connection; wrong code; camera denied. Compare `sha256sum` / `Get-FileHash` on both ends.
