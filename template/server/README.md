# cPanel storage server

This server keeps release files on your cPanel disk instead of Firebase Storage.
Firebase Auth, Firestore and Cloud Functions stay as they are.

- The browser uploads with its Firebase ID token. The server checks the token
  signature against Google's public keys, so no service account key is needed.
- Each file gets a link with a secret token, for example
  `https://files.example.com/files/releases/UID/REL/audio/123_track.wav?token=...`.
  Cloud Functions can download that link without a login.
- The server only handles files. Firebase Hosting, or Apache on cPanel, serves
  the built app from `dist`.

## Files

| Path | Purpose |
| --- | --- |
| `server/index.js` | HTTP server: upload, download, metadata, delete |
| `src/services/storage.js` | Browser adapter that replaces `firebase/storage` |
| `storage-data/` | Default file folder (gitignored) |

## Environment variables

Set these in the cPanel Node.js application panel.

| Variable | Required | Purpose |
| --- | --- | --- |
| `FIREBASE_PROJECT_ID` | Yes | Firebase project ID, e.g. `stardust-49c1b`. Used to check ID tokens. |
| `FILES_PATH` | Yes | Absolute folder for files, outside `public_html`, e.g. `/home/USER/stardust-files`. |
| `STORAGE_SECRET` | Recommended | Signs download links. If unset, the server creates `FILES_PATH/.secret` once. |
| `APP_ORIGIN` | Recommended | Comma-separated browser origins allowed to call the API, e.g. `https://app.example.com`. |
| `PUBLIC_ORIGIN` | Recommended | Public HTTPS origin of this server, used in file links, e.g. `https://files.example.com`. |
| `MAX_UPLOAD_MB` | Optional | Largest accepted file. Defaults to 500. |
| `USER_QUOTA_MB` | Optional | Disk space for each account. Defaults to 10240 (10 GB). |
| `UPLOAD_RATE_PER_MINUTE` | Optional | Uploads allowed for each account per minute. Defaults to 30. |
| `PORT` / `HOST` | Optional | cPanel/Passenger supplies `PORT`. `HOST` defaults to `127.0.0.1`. |

Build-time variable for the browser:

| Variable | Purpose |
| --- | --- |
| `VITE_STORAGE_API_URL` | Origin of this server, e.g. `https://files.example.com`. Leave empty only when the app and the server share an origin. |

Cloud Functions variables (Firebase):

| Variable | Purpose |
| --- | --- |
| `STORAGE_SERVER_URL` | Same origin as `PUBLIC_ORIGIN`. |
| `STORAGE_SERVER_SECRET` | Shared secret. Must match the server value. |

## Deploy on cPanel

1. Upload the `template` folder to `/home/USER/stardust` (not `public_html`).
2. In **Setup Node.js App** or **Application Manager**, create an application:
   - Application root: `/home/USER/stardust`
   - Application URL: your subdomain
   - Startup file: `server/index.js`
   - Node.js 20 or 22, production mode
3. Add the environment variables above.
4. Run **Run NPM Install**.
5. Start or restart the application.
6. Open `https://your-subdomain/api/storage/health`. It must return `{"ok":true}`.

Then build the app with `VITE_STORAGE_API_URL` set to that subdomain, and deploy
it to Firebase Hosting as before.

## Local test

```sh
# terminal 1
FIREBASE_PROJECT_ID=stardust-49c1b node server/index.js

# terminal 2
npm run dev
```

Vite proxies `/api/storage` and `/files` to `http://127.0.0.1:8787` in
development mode.

## Limits

- Each account has a disk quota (`USER_QUOTA_MB`) and an upload rate
  (`UPLOAD_RATE_PER_MINUTE`). Disk use is counted from the uid in the file
  path and rebuilt when the server starts.
- The server checks the first bytes of every upload against its extension.
  Audio, images, XML, text, JSON, PDF and ZIP are accepted; other types get
  `415`.
- One server, one disk. Back up `FILES_PATH` and `STORAGE_SECRET` together,
  because the secret is needed to keep old links valid.
- The host's Apache/Passenger request limit can be lower than `MAX_UPLOAD_MB`.
  Raise it in cPanel or lower the limit.
- Files are not on a CDN. Large masters download at the speed of your host.
- Existing Firebase Storage files are not copied. Old URLs keep working while
  the Firebase bucket exists; new uploads go to cPanel.
