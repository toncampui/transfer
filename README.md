# TONICAMACHO.PRO transfer backend

The public page remains static on GitHub Pages. This Node.js API runs on the Raspberry Pi and stores uploaded files on its local disk.

## Raspberry Pi setup

1. Install Node.js 22 or newer and clone this repository.
2. Create and edit the environment file:

   ```sh
   cp .env.example .env
   ```

   Set `UPLOAD_DIR` to a persistent disk location, `PUBLIC_BASE_URL` to the HTTPS hostname assigned to the Cloudflare Tunnel, and `CORS_ORIGINS` to `https://toncampui.github.io`.
3. Install and start the API:

   ```sh
   npm ci
   npm start
   ```

4. Configure the Cloudflare Tunnel hostname to forward to `http://127.0.0.1:3000`. Do not expose the Pi by opening a router port.
5. In `config.js`, set `window.TRANSFER_API_URL` to the same HTTPS API hostname, then push that change to GitHub Pages. The URL is public configuration, not a secret. It stays empty by default on the deployed site; local `localhost` pages use `http://127.0.0.1:3000`.

Check that the API is reachable at `https://YOUR_API_HOST/api/health`; it should return JSON with `ok: true` and `publicUrlConfigured: true`.

## Local checks

Run `npm ci` and `npm test` to install dependencies and exercise the upload, share, download, size-limit, disk-space, and cleanup paths. For a local browser test, serve the static files from `http://localhost:8000` and start the API on port `3000`; `config.js` points local pages to that API. Add `http://localhost:8000` to `CORS_ORIGINS` in `.env` for this local setup.

The API source is TypeScript under `src/server/`. `npm run build` compiles it to `dist/`, `npm run typecheck` checks it, and `npm start` builds before launching the server. Keep `dist/` out of Git; it is generated during install/run.

Uploads are sent in 8 MiB chunks, so the browser does not need to send a single multi-gigabyte request through the tunnel. Files can be up to 2 GiB each; there is no per-folder size cap. The API stops accepting chunks if the configured free-space reserve would be breached (1 GiB by default).

Completed folders stay on disk until manually deleted. Remove a folder's directory under `UPLOAD_DIR/shares/` to delete its files and invalidate its share link. Incomplete uploads are removed after 24 hours.

Share links are unguessable bearer links: anyone who has a link can download that folder. The API is rate-limited and accepts browser requests only from the configured CORS origins, but CORS is not authentication. Keep the Cloudflare hostname public only if you intend to accept public uploads.
