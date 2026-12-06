# Castomo / キャストモ

Online community for anglers across Japan: homespot tide page, trip board with ride sharing, catches, private groups, chat, friends-first feed, EN/JP, light/dark. Includes an admin dashboard and a feedback inbox.

Node 22.5+ (uses the built-in `node:sqlite`). No npm install needed.

## Run

    node server.js                      # http://localhost:3000
    PORT=8080 DATA_DIR=/var/lib/castomo node server.js

Data lives in `DATA_DIR` (default `./data`): `castomo.db` (SQLite) and `uploads/` (photos). Back up that folder.

| Variable | Purpose |
|---|---|
| `PORT`, `HOST` | listen address (default 3000, 0.0.0.0) |
| `DATA_DIR` | where the database and photos are stored |
| `COOKIE_SECURE=1` | set when served over HTTPS (do this in production) |
| `TRUST_PROXY=1` | set when behind nginx/Caddy/Cloudflare so rate limits see real IPs |
| `TRUST_PROXY_HOPS` | number of reverse proxies in front of the app (default 1; Cloudflare + Caddy = 2). The client address is taken that many entries from the END of `X-Forwarded-For`, so forged values on the left are ignored |
| `ADMIN_SETUP_CODE` | optional secret (16+ chars) to claim the first owner from the browser |

Put it behind a reverse proxy that terminates HTTPS (Caddy is the simplest), keep the process alive with systemd or a host like Fly.io / Render / a VPS with a persistent disk.

## Admin accounts (the whitelist)

Admin rights are a `role` column on the user (`user` / `admin` / `owner`), checked in the database on every request. There is no nickname or email list in code, because anyone can register any free nickname.

1. Register your normal account in the app.
2. Make yourself the first owner, either way:
   - On the server: `node admin.js grant <your-nickname> owner`
   - Or set `ADMIN_SETUP_CODE`, restart, open your account menu and enter the code (works only while no owner exists).
3. Open the **Admin** tab, then **Admins**: owners add or remove admins by nickname. Admins can manage spots, feedback and moderate content; only owners change the admin list.

Other CLI: `node admin.js list`, `node admin.js revoke <nickname>`. Every admin action is written to the Activity log.

## Feedback and replies

Any signed-in user can send a Bug / Idea / Other message (Feedback button). Admins see them in Admin > Feedback, set a status and write a reply. Saving a reply also sends it to that user's Inbox (header button, with an unread badge) labelled "Message from a Castomo admin". Editing the reply text sends a new message; changing only the status does not.

## Map

- **Map tab:** every active spot is pinned (clustered when zoomed out), coloured by saltwater / brackish / freshwater. Search by name or prefecture, filter by water type, tap a pin or list item to see the spot and the catches posted there. Tap a photo for full details with likes and comments.
- **Private pins:** "Add my pin", then tap the map. Pins are stored per user and returned only to their owner; they never appear in other users' data or in the admin dashboard. (Whoever has access to the server's database file could still read them, so keep `DATA_DIR` private and back it up securely.)
- **Base map:** Geospatial Information Authority of Japan (国土地理院) tiles, attribution shown on the map. Leaflet is bundled in `public/vendor` (no CDN).
- **More spots:** the 201 built-in spots are hand-picked. Owners can click Admin > Spots > "Import from OpenStreetMap" to add named fishing spots from OpenStreetMap (© OpenStreetMap contributors, ODbL). Coverage is partial; prefecture is taken from the nearest existing spot and saltwater/freshwater is guessed from tags and distance to the coast, so review imported spots and fix or hide wrong ones. Re-running only adds new ones.

## Tests

    npm test

## Tide and weather data

- **Tide:** official Japan Meteorological Agency (JMA) tide-table predictions for the nearest of 239 JMA stations (hourly levels plus exact high/low times), downloaded once per year per station and cached in `DATA_DIR/cache`.
- **Weather, wind, sunrise/sunset:** Open-Meteo (free, no API key), cached 30 minutes.
- Each spot has coordinates (editable in Admin > Spots; required for new spots). Freshwater spots show weather only.
- Tide is a prediction for the nearest station, not your exact spot, and does not include weather effects (storm surge, pressure). The home page names the station and distance.
- If the data cannot be loaded, the page says so and shows clearly labelled SAMPLE numbers instead.
- Check it works from your server: open `https://YOUR-SITE/api/forecast/nagoya` and look for `"station":{"code":"NG"...}` and 7 days of data. Server logs print `[forecast] ...` lines if JMA or Open-Meteo cannot be reached.

## Reports and moderation

Signed-in users see a **⚑ Report** link on other people's trip posts, catch photos and comments. They pick a reason (spam or advertising, not fishing related, other) and may add a note. Each user can report an item once, and not their own.

Admins see the reports in **Admin → Reports** (the tab shows the number of open reports):

- **Delete content** removes the post, the photo (including the file on disk) or the comment, closes every open report about it, and sends the author a message in their inbox saying an admin removed it and why.
- **Dismiss report** keeps the content and closes the report.

Every decision is written to the Activity log. Admins can still delete any post directly. Chat messages and banning users are not part of this. The database upgrades itself on start (schema v6).

## Keeping accounts and data on Render

Castomo stores everything (accounts, posts, photos, cached tide files) in `DATA_DIR`. Render's free web service has an ephemeral filesystem, so that folder is wiped on every deploy and restart and accounts disappear. To keep data:

1. Use a paid web service (Starter or higher).
2. Add a **Disk** to the service (Render dashboard → your service → Disks), mount path `/var/data`, 1 GB is plenty.
3. Set the environment variable `DATA_DIR=/var/data` and redeploy.

Disks are only available on paid services, and a service with a disk cannot run more than one instance.

## Finding missing fishing spots

- **Import (owner):** Admin → Spots → *Import from OpenStreetMap* runs in the background, one request per region of Japan (nine in all, with backup Overpass servers if the first one refuses), and shows progress. It takes a few minutes, keeps whatever regions succeeded, and reports any that failed (run it again to retry them; spots already added are skipped). Server log lines starting with `[osm]` say why a region failed. It also finds places by name (海釣り, 釣り公園, 釣り場, 釣り堀, Fishing Park/Pier and so on) in addition to places tagged as fishing. Run it again after updating. Imported spots can be edited or hidden like any other.
- **Photo date and location:** when you pick a photo, the browser reads its EXIF data (the uploaded copy is still stripped of all location data). The *Date caught* field is set to the day the photo was taken (you can change it), and if the GPS point is within 600 m of a listed spot, that spot is selected.
- **General vs exact location:** if the photo was taken away from every listed spot, other users see only a *general area* (a dashed circle of about 5 km on the map, never the exact point). The angler who posted it sees an exact 📷 pin on their own map. Before posting, a caution explains this. The server sends exact coordinates only to the owner of the photo.
- **New spots from photos:** such photos are also counted toward a hidden candidate place. When a candidate has photos from **10 or more different anglers, or 20 or more photos from one angler**, all admins get a notification in their inbox (once per place) and it appears in **Admin → New spots** and as a `?` pin on admins' maps. Admins give it a name, type and prefecture and press *Make public*, or *Reject*. Tune with `CANDIDATE_MIN_ANGLERS` (10) and `CANDIDATE_MIN_SOLO` (20).
- Deleting a catch also removes its contribution to a candidate.

## Base maps

The map uses Leaflet with three base layers, chosen with the buttons under the map (the choice is remembered per browser):

- **Map** (default): OpenFreeMap vector tiles (`tiles.openfreemap.org`, free, no key) drawn with MapLibre GL, bundled in `public/vendor/maplibre`. Labels follow the site language: English uses `name:en` and falls back to the local name where no English name exists in OpenStreetMap; Japanese uses `name:ja`.
- **GSI**: Geospatial Information Authority of Japan standard map.
- **Satellite**: GSI seamless aerial photos.

If OpenFreeMap cannot be reached or the browser has no WebGL, the map switches to GSI automatically. The Content-Security-Policy in `server.js` allows `tiles.openfreemap.org` and `cyberjapandata.gsi.go.jp`. Attribution for each source is shown on the map; keep it.

## My profile page

Clicking your name in the header (or anywhere your own name appears) opens your profile page:

- **Profile picture:** upload a photo (cropped to a square and shrunk in the browser) or remove it. It is stored in `DATA_DIR/uploads`, replaced files are deleted, and it shows next to your name everywhere.
- **Appearance:** Auto / Light / Dark. The choice is remembered in the browser. Visitors who are not logged in still see the theme switch in the header.
- **Your activity:** trips you host or joined and catches you posted, newest first, with filters. API: `GET /api/me/history`.

The database adds an `avatar` column on start (schema v8).

## Navigation (mobile-first)
- Bottom bar: Tide / Map / Board / Catches. Top bar: ☰ menu, title, language toggle, bell (inbox), avatar (profile).
- ☰ drawer: Groups, Chat, Anglers + Admin (admins only), language, Feedback, Log out.
- Anglers is hidden from non-admins in the UI (the API is unchanged). Friend requests are accepted on a user's profile page.

## OpenStreetMap import
Runs as a background job, one region at a time, and shows the current area. If it fails, the error shows `[host: code]`; check server logs for `[osm]` lines.

## Phase 0 hardening (branch `phase0-hardening`)

- **Password reset (admin-issued code):** Admin > Admins > "Reset a password" (or `node admin.js reset <nickname>` on the server) creates a one-hour, single-use code. The user enters it under "Forgot password?" on the login sheet. Resetting signs out all of that user's devices. Only an owner can reset an admin or owner. Every code issue and reset is in the Activity log.
- **Photos:** the server now strips EXIF/GPS/XMP/comments from every uploaded JPEG itself (pixels untouched). For photos uploaded earlier run `node strip-uploads.js` (dry run) then `node strip-uploads.js --apply`, after a backup.
- **Logged-out visitors** get the trip board and spots only: no catches, and for people just nickname and picture. Catches, groups and chat need an account. Anglers tab stays admin-only; every logged-in user can use "Find anglers" in the menu to search by nickname or name.
- **Trips:** members can leave, the host can remove a member and edit date/time/spot/meeting point/fish/note/seats, and members get an inbox notice when a trip is cancelled or they are removed. A freed ride seat is returned (members accepted before this update were not recorded as taking a seat, so their seat is not returned).
- **Sessions:** changing your password signs out your other devices. Login throttling is per address + nickname, so strangers cannot lock someone out.
- **Database (schema v10, additive):** new tables `reset_codes`, `dm_rooms`; new column `post_members.ride`; lookup indexes. Chat room lists no longer scan the messages table.

## Backups

`node backup.js [dir]` writes a consistent, integrity-checked snapshot (`VACUUM INTO`) and keeps the newest 14. `deploy/backup.sh` runs it and, if `BACKUP_BUCKET=gs://...` is set, copies snapshots and photos to Google Cloud Storage. `deploy/castomo-backup.service` + `.timer` run it nightly (examples; check paths and user on your VM). **Restore:** stop the service, copy a snapshot to `DATA_DIR/castomo.db` (delete any `castomo.db-wal`/`-shm` next to it), restore `uploads/`, start the service. Rehearse this once on a spare copy.

`deploy/` also holds example systemd and Caddy files. They are examples, not applied automatically.

## Note on duplicate client files

The repo root has `app.js` and `app.css` as well as `public/app.js` and `public/app.css`. The server only serves `public/`. The two copies differ in both directions (root has a screen-fitting tide chart; public has the bottom nav and menu), so neither is safe to delete until you decide which changes to keep.
