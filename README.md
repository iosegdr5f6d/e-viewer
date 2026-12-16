# e621 Post Browser

Functional dark-themed e621 post browser using a single Node.js entry point (`server.js`).

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Render

Build command: `npm install`

Start command: `npm start`

The server listens on Render's supplied `PORT` environment variable.

## Environment variables

- `PORT` — supplied by Render; defaults to `3000` locally.
- `E621_BASE_URL` — optional, defaults to `https://e621.net`.
- `E621_USER_AGENT` — optional descriptive e621 User-Agent.
- `TRUST_PROXY` — set to `true` when running behind a trusted reverse proxy. It is automatically enabled when `RENDER=true`.
- `TRUST_PROXY_HOPS` — number of trusted proxy hops; defaults to `1`.

## Architecture

`server.js` serves the static frontend and proxies e621 API requests. The frontend keeps per-browser navigation state in `sessionStorage`, so users behind the same public NAT address do not share browsing state.

### API request pacing and cache

All e621 API requests from the server are placed in one shared queue because requests from every browser share the server's egress IP. Ordinary post/search requests retain a minimum 1000 ms spacing. Tag autocomplete and validation requests use a 600 ms minimum spacing, remaining below e621's documented two-requests-per-second ceiling. Queue transitions preserve the stricter interval required by the preceding request, so a tag request cannot shorten the delay after an ordinary request. Successful API/search/tag responses are also held in a short-lived, bounded server cache, and concurrent requests for the same tag lookup share one in-flight request.

A genuine HTTP 429 is surfaced as a rate-limit error; the application does not immediately retry in a loop.

### Video/media pipeline

The browser loads post media from e621's CDN. When e621 supplies an H.264 MP4 alternate for an MP4 or WebM post, the browser uses that alternate rather than the original file so the video track is broadly supported by browsers.

The CDN supplies the normal HTTP byte-range response required for seeking and decoding.

The frontend retains fetched post metadata in memory for the active search and preloads media for the one previous post and the next three posts. Images are fetched into detached image elements at low priority; videos use detached, muted, metadata-only elements and are never played until they become the active post. When a preloaded post becomes current, its warmed media element is reused instead of creating a second element. The next API page is fetched in the background before the current buffer is exhausted, and navigation reuses that request rather than requesting the same page twice.

Videos use native controls, autoplay, preload, inline playback, and `volume = 1.0` without an audio-unlock overlay. Audible autoplay is attempted normally; if the browser blocks it, the video remains usable for manual playback. Video elements also use the width/height supplied by e621 so they do not fall back to the browser's 300x150 default size while media metadata is unavailable.

### Tag autocomplete and validation

The tag input uses the e621 `/tags.json` API through the existing server proxy. Prefix matches provide ordinary partial autocomplete; when they do not fill the suggestion list, the server supplements them with e621's `search[fuzzy_name_matches]` results ordered by similarity. Suggestions are therefore returned tag records rather than a locally maintained or guessed vocabulary. Outdated autocomplete responses are aborted or ignored, and duplicate concurrent server lookups are coalesced.

The browser incrementally builds a persistent tag cache in IndexedDB. It stores only tag names and recommendation sets actually returned by e621; it does not download the full tag database. The cache is local to the browser profile and website origin, survives reloads and later visits, and is not shared across users or devices. The tag index is limited to 5,000 records and exact-query recommendation sets to 1,000 records. Verified tag names remain in the local index for up to seven days; cached valid-tag verdicts and non-empty recommendation sets are reused for up to 24 hours. Empty recommendation sets are retained for 60 seconds, and confirmed invalid-tag verdicts for only 10 minutes. Expired and excess records are pruned. If IndexedDB is unavailable or storage fails, autocomplete and validation fall back to their in-memory and online behavior.

Autocomplete first checks an exact cached recommendation set, then searches the locally accumulated verified tag index using case-insensitive prefix, substring, and approximate matching. Local matches can appear while e621 is being queried. If there are enough relevant local matches, no online request is needed; otherwise e621 is queried and verified suggestions are saved for later use. An absent tag in the local index is never treated as invalid.

A tag is checked only after a separating space completes it (or after the backend identifies it during a failed search). Exact validation uses e621's exact tag lookup and checks active e621 tag aliases, so current tags and active aliases are accepted while tags in the invalid category or confirmed missing tags are rejected. Only successful online validation is cached as valid; only a negative result confirmed by e621 is cached as invalid, and that negative result expires quickly. If the online lookup fails, the tag remains unclassified rather than being incorrectly marked invalid. Invalid completed tags receive a red underline and a contextual menu with e621-sourced alternatives. Selecting an alternative replaces that token while preserving other search terms and any `-`/`~` search modifier. Metatags such as `rating:safe` and direct post IDs/URLs are excluded from tag validation.

### Search normalization

There is one authoritative search normalization function. The selected rating/order dropdowns override manually supplied `rating:`/`order:` tokens. `rating:any` adds no rating filter and `order:default` adds no explicit order tag.

### Logging and IPs

Server logs include the requested user/IP events and browser-displayed media warnings in the form `[WARN] user IP caused 'message'`. Next and Previous navigation logs include the ID of the post displayed after the navigation action; when navigation cannot change the post, the currently displayed post ID is logged. The URL and log ID are derived from the same post object. Localhost may appear as `127.0.0.1` or `::1`; this is normal because the Node process is receiving a local connection. Trusted forwarded headers are only used when proxy trust is explicitly enabled (or the deployment is marked `RENDER=true`).

## Main files

- `server.js` — server, e621 API proxy, bounded cache, request queue, logging, IP handling.
- `public/index.html` — UI shell; document title is exactly `Render`.
- `public/app.js` — controls, navigation, search, media lifecycle, tags panel, keyboard shortcuts.
- `public/styles.css` — dark responsive layout and media sizing.
- `package.json` — startup configuration.

## Optional e621 account sync

When configured, this build runs e621 API requests as one account. The server keeps the API key private and sends authenticated requests directly to e621, including searches that use account-only tags.

Configure these **Render environment variables** (or equivalent server environment variables locally):

```text
E621_ACCOUNT_USERNAME=YOUR_E621_USERNAME
E621_ACCOUNT_API_KEY=YOUR_E621_API_KEY
```

`account.config.js` reads only from these environment variables; it contains no hard-coded credential fallback. The API key therefore stays on the server and is never sent to the browser.

Use an e621 **API key**, not your account password and not a browser-cookie export. The browser never receives the API key. If either environment variable is unset, requests remain unauthenticated.

### Security note

Do not commit real API credentials to a public repository. For Render, use the service's environment-variable settings and leave the placeholder values in `account.config.js`. If you hard-code a key locally, treat the resulting file as a secret.
