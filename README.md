# TONICAMACHO.PRO transfer backend

The public page remains static on GitHub Pages. This Node.js API runs on the Raspberry Pi and stores uploaded files on its local disk.

## Raspberry Pi setup

1. Install Node.js 22 or newer and clone this repository.
2. Create and edit the environment file:

   ```sh
   cp .env.example .env
   ```

   Set `UPLOAD_DIR` to a persistent disk location, `PUBLIC_BASE_URL` to the API's HTTPS origin, `SHARE_BASE_URL` to `https://transfer.tonicamacho.pro`, and `CORS_ORIGINS` to the frontend origins, for example `https://toncampui.github.io,https://transfer.tonicamacho.pro`. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` using your mail provider's SMTP settings; `NOTIFICATION_EMAIL` defaults to `info@tonicamacho.pro`.
3. Install and start the API:

   ```sh
   npm ci
   npm start
   ```

4. Configure the Cloudflare Tunnel hostname to forward to `http://127.0.0.1:3000`. Do not expose the Pi by opening a router port.
5. The frontend is configured to use the multipart API at `https://api.transfer.tonicamacho.pro`; local `localhost` pages use `http://127.0.0.1:3000`.

Check that the API is reachable at `https://YOUR_API_HOST/api/health`; it should return JSON with `ok: true` and `publicUrlConfigured: true`.
The health response also includes `smtpConfigured`. It must be `true` for upload notification emails. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, and `NOTIFICATION_EMAIL`, then restart the API process.

## Local checks

Run `npm ci` and `npm test` to install dependencies and exercise the upload, share, download, size-limit, disk-space, and cleanup paths. For a local browser test, serve the static files from `http://localhost:8000` and start the API on port `3000`; `config.js` points local pages to that API. Add `http://localhost:8000` to `CORS_ORIGINS` in `.env` for this local setup.

The API source is TypeScript under `src/server/`; the browser upload helper is in `src/client/upload.ts` and compiles to the static `assets/upload.js` file used by GitHub Pages. `npm run build` compiles both, `npm run typecheck` checks them, and `npm start` builds before launching the server. Keep `dist/` out of Git; it is generated during install/run.

The frontend sends one `multipart/form-data` request to `POST /upload`, with the folder name in `folderName` and each file in a `files` field. The API streams files to disk, publishes the folder, and returns its `shareUrl` only after the upload succeeds. The interface shows an indeterminate upload status because Fetch does not expose upload progress. The server allows up to 100 files and 2 GiB per file, but the proxy or tunnel may impose a lower limit on the complete multipart request body.

Opening a returned `https://transfer.tonicamacho.pro/:token` link displays a responsive client-delivery gallery with the folder name, upload date, file count, total size, previews, and individual downloads. The Cloudflare Worker forwards the 16-character token and its `/arxiu/` file routes to the API. Raster images (AVIF, GIF, JPEG, PNG, and WebP) and MP4/WebM videos can be previewed inline; other formats remain downloadable without being rendered in the page. Previously issued `/share/:token` links continue to work.

The API also retains the chunked endpoints at `POST /api/transfers`, `PUT /api/transfers/:uploadId/files/:fileId/chunks/:chunkIndex`, and `POST /api/transfers/:uploadId/complete` for clients that need chunked uploads.

Completed shares stay on disk until manually deleted. New share directories are written directly under `UPLOAD_DIR/<token>` with the existing manifest and `files/` layout; the API does not create `UPLOAD_DIR/shares/`. Previously created directories under `UPLOAD_DIR/shares/<token>` remain readable for existing links. Remove the token directory to invalidate a share link, and remove its separate timestamped archive folder under `UPLOAD_DIR/` to delete the archive copy too. Each completed upload creates an archive folder named `YYYYMMDD_hhmmss_<sanitized-folder-name>` using UTC time. Its `info.txt` lists the share token, upload date, and files, plus the client IP observed by the API through its trusted proxy, approximate country from Cloudflare when available, inferred operating system, and browser language. Sender name, email, message, and the full user-agent string are not stored. Client technical metadata is removed from `info.txt` automatically after 30 days; the file copies and sharing details remain until manually deleted. The archive is separate from each share directory, so it does not affect the share manifest or web gallery. Incomplete uploads are removed after 24 hours.

The upload page does not set analytics or advertising cookies. It stores the selected language and cookie-notice acknowledgement in browser storage; dismissing the notice without accepting is remembered for the current session only. Full cookie details are available in `cookies.html`, linked from the notice and upload page. Hosting and security providers may process technical data needed to deliver and protect the service.

After a successful upload, the API emails the folder name, file names and sizes, and share link to `NOTIFICATION_EMAIL`. Mail delivery failures are logged and reported to the upload page without marking the completed upload as failed.

Share links are bearer links: anyone who has a link can download that folder. New short links use 16 random hexadecimal characters (64 bits); use a longer token format if your threat model requires more guessing resistance. The API is rate-limited and accepts browser requests only from the configured CORS origins, but CORS is not authentication. Keep the Cloudflare hostname public only if you intend to accept public uploads.
