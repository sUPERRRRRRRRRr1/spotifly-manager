# Spotify Playlist Manager

A self-hosted single-user web app for managing your Spotify library: select any of your playlists (plus Liked Songs) as sources, see a unified dashboard with dedupe info and top-artist / top-genre charts, manually tag songs with your own category names, and push each category back to Spotify as a new playlist.

Stack: Node.js + Express backend (OAuth PKCE proxy to the Spotify Web API), single-page vanilla-JS frontend, dark theme with `#1DB954` accent.

## Features

- **PKCE OAuth login** — click once, the `/callback` redirect is handled for you.
- **Pick any playlists as sources**, including Liked Songs.
- **Dashboard**: total / unique / categorized / duplicate counts, plus three live bar charts (category share, top artists, top genres).
- **Song browser** with album art, source-playlist badges for duplicates, search across title/artist/album, and dropdown filters by source playlist and by category.
- **Manual categorization**: define your own category names, multi-select songs (with shift-click range select), click a category chip to toggle membership. A song can belong to multiple categories.
- **Create playlists**: one click pushes each category back to Spotify as a new playlist (private by default; toggle for public).
- Category assignments persist in your browser's `localStorage`, so they survive reloads.

## Setup

### 1. Prerequisites

- Node.js 18+ (uses the built-in `fetch`).
- A Spotify Developer App with `http://127.0.0.1:8888/callback` whitelisted as a redirect URI.
  - Create one at https://developer.spotify.com/dashboard if you don't have one.

### 2. Install

```bash
npm install
```

### 3. Configure

Copy the example env file and fill in your Spotify Client ID:

```bash
cp .env.example .env
```

Edit `.env`:

```
SPOTIFY_CLIENT_ID=your_spotify_client_id_here
SPOTIFY_REDIRECT_URI=http://127.0.0.1:8888/callback
PORT=8888
SESSION_SECRET=replace_with_a_long_random_string
```

Generate a strong session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> The Spotify Client ID used by PKCE flow is **not** a secret — it ships to the browser in OAuth redirects. It's fine to commit. The `.env` file itself is git-ignored only to keep `SESSION_SECRET` and per-machine config private.

### 4. Run

```bash
node server.js
```

Open http://127.0.0.1:8888 in your browser and click **Connect Spotify**.

## Using the app

1. **Connect Spotify** — you'll bounce through the Spotify consent screen once and land back on the picker.
2. **Pick source playlists** — tick any of your playlists, plus Liked Songs. Click **Load tracks**.
3. **Browse & filter** — search the table, or filter by source playlist / category. Duplicates across selected playlists get a green `×N` badge.
4. **Categorize** — type a new category name in the sidebar (e.g. `Jazz`, `Japanese`, `Workout`) and hit Add. Select rows in the table (click, shift-click for ranges, or use the header checkbox), then click a category chip to toggle membership. Multiple categories per song is fine.
5. **Create playlists** — toggle public/private and click **Create from categories**. Each non-empty category becomes a new Spotify playlist; status and links appear below the button.

## Project layout

```
.
├── server.js              Express + PKCE OAuth + Spotify API proxy
├── package.json
├── .env / .env.example    Config
├── .gitignore
└── public/
    ├── index.html         Single-page UI
    ├── styles.css         Dark theme
    └── app.js             Frontend state + rendering
```

## Notes & limitations

- Single user, localhost only. Token lives in an in-memory Express session keyed by cookie.
- Category assignments are in `localStorage` — they live in **the browser you used**, not on the server. Clearing site data wipes them.
- Spotify has no "language" field on tracks, so the genre bar approximates it (many genre tags like `j-pop`, `k-pop`, `latin` imply a language).
- Local files (`is_local`) in playlists are skipped — they can't be re-added to new playlists via the API.

## License

MIT — do what you want.
