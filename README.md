# Leechio

A TorrentLeech addon for Stremio.

Leechio is for people who already have a [TorrentLeech](https://www.torrentleech.org) account. When you open a movie or an episode in Stremio, it lists the matching releases from the tracker. Pick one, and it starts playing while it downloads. You can seek, too.

It runs on your own computer. Your login stays on that computer and is never sent to Stremio.

> **For educational purposes only. Use it at your own risk.**
> Use it only if you have enough upload credit and bonus points, or a VIP account.
>
> This project is unofficial and is not affiliated with TorrentLeech or Stremio. You need your own account, and the tracker's rules (ratio, seeding, one account per person) still apply.

## Why it exists

Stremio's built-in torrent engine gets no peers from TorrentLeech: private trackers keep a list of allowed clients, and Stremio's engine is not on it, but stock libtorrent is. Leechio therefore ships its own small streaming engine, built on unmodified libtorrent. The engine downloads the part of the file that the player is reading, so you can jump around in a movie without waiting for the download to catch up.

## Install (Windows)

Download `Leechio-Setup.exe` from the [Releases](../../releases) page and run it. Node.js and Python are bundled, so nothing else needs to be installed. It installs for the current user only and does not need administrator rights.

The installer is not code-signed, so Windows SmartScreen will say "unknown publisher". Choose **More info**, then **Run anyway**, or build it yourself from this repository.

Then:

1. Start **Leechio** from the Start menu. A settings page opens in your browser.
2. Enter your TorrentLeech login and RSS key, choose your categories, and press **Install in Stremio**.
3. In the **Stremio desktop app**, open **Addons**, paste the copied address into the search box, and press **Install**.

The address looks like `http://127.0.0.1:7000/<random token>/manifest.json`. Use the desktop app for this step, because Stremio's website cannot add plain `http` addresses.

## Install from source

You need Node.js 18 or newer and Python 3.10 to 3.13.

```
git clone https://github.com/tr33k/Leechio.git
cd Leechio
npm run setup     # once: creates a Python environment with libtorrent
npm start         # http://127.0.0.1:7000/configure
```

`npm run setup` tries the Pythons it finds and keeps the first one that can load libtorrent. Newer Python versions often have no libtorrent package yet, so Python 3.12 is the safe choice.

## Using it

- **RSS key:** on TorrentLeech, go to Profile, then Edit profile. The addon uses the key to download `.torrent` files.
- **2FA:** if two-factor login is turned on, use the **Cookies** tab. Log in on torrentleech.org, open your browser's developer tools, and copy the `tluid` and `tlpass` cookies. The cookies stop working if you log out of the site.
- **Movie categories:** choose which TorrentLeech categories to search. Cam and telesync are listed but not ticked by default. Each stream shows the category it came from.
- **Foreign:** TorrentLeech keeps non-English titles in a separate section. Leechio has separate switches for foreign movies and foreign series.
- **Anime:** titles from the Kitsu catalogue work too. TorrentLeech files anime in its own category and tags it with AniList ids, and Leechio searches by that id and by name.
- **TV shows:** many releases on the tracker are season packs. The addon opens each candidate's file list, keeps the ones that contain your episode, and plays that file.
- **Start with my computer:** a switch on the settings page, off by default.
- **Downloads:** `http://127.0.0.1:7000/status` shows what is downloading right now.

To change settings later, use the gear next to the addon in Stremio's Addons list, or open `http://127.0.0.1:7000/configure` on the PC. Both edit the installed addon in place. Saved logins and keys are never shown again, so those fields stay empty and say "saved".

## How it works

```
Stremio ──► addon (Node.js, port 7000) ──► TorrentLeech   search, .torrent download
                 │
                 └──► engine (Python + libtorrent, port 7100) ──► BitTorrent peers
```

- The **addon** answers Stremio's stream requests. It finds releases, builds the list, and proxies the video from the engine.
- The **engine** is the only process that sees the tracker URL with your passkey. It downloads only the video file you play. While you watch, the pieces the player needs next get download deadlines, and seeking moves those deadlines. The engine reads ahead only up to a set limit. Closing the player stops the download, and the data already downloaded stays on disk.
- To start sooner after you press play or seek, the engine passes on the first few megabytes as they arrive, before their piece has been checked. A bad block from a peer could cause a brief glitch there; the piece is still checked and fetched again for the copy on disk. Set `ENGINE_PARTIAL=0` to play only checked data.
- Titles are looked up through Cinemeta, which receives only the IMDb id. Anime from Kitsu is looked up through Kitsu and its Stremio addon, which receive only the Kitsu id.

## Privacy and security

- Settings are stored in `data/users.json`, encrypted with AES-256-GCM. The key is `data/secret.key`. Keep that folder private and out of backups you share.
- Stremio syncs addon addresses to its servers. The address holds only a random token, never a login or RSS key.
- The addon listens on `127.0.0.1` only, and its setup and status pages refuse requests from other machines, even if you expose the addon to your network.
- The play links Stremio receives point at the local addon and contain no passkey.

## Limits

- **This computer only.** A TV or phone cannot use the addon. Stremio's apps refuse plain `http` addons on other machines, so it would need HTTPS, for example through a VPN such as Tailscale.
- **Cold starts are slow.** A title with few seeders can take up to a minute to show the first frame. Seeking afterwards is quick.
- **Unofficial endpoints.** TorrentLeech has no public API. The addon uses the website's own JSON endpoints, which can change without notice. The code that talks to them is in `src/torrentleech.js`.
- **It uploads.** While the engine runs it shares what it has downloaded, which helps your ratio. Incoming connections work best if TCP port 51999 is forwarded on your router; it also works without this.
- **Disk use.** Watched parts of a video stay in `engine/downloads` and are never cleaned up automatically. To free up space, stop the addon and delete the folder's contents.

## Configuration

Environment variables, all optional:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `7000` | Addon port |
| `HOST` | `127.0.0.1` | Interface to listen on |
| `TL_DATA_DIR` | `./data` | Where the encrypted settings are kept |
| `TL_PYTHON` | auto | Python interpreter for the engine |
| `ENGINE_PORT` | `7100` | Engine port (local) |
| `ENGINE_URL` | none | Use an engine you run yourself |
| `ENGINE_DIR` | `./engine/downloads` | Where the engine writes video data |
| `ENGINE_LISTEN_PORT` | `51999` | BitTorrent port |
| `ENGINE_BUFFER_MB` | `512` | Read-ahead kept past the playback position |
| `ENGINE_PARTIAL` | `1` | `0` waits for each piece to be checked before playing it |

## Project layout

```
src/            the addon
  index.js        entry point
  server.js       routes
  streams.js      builds the stream list for a movie or episode
  torrentleech.js tracker client
  release.js      matching release names to titles
  files.js        choosing the file to play inside a torrent
  settings.js     what can be configured
  store.js        encrypted settings
  engine/         client for the Python engine, and Python discovery
engine/         the streaming engine (engine.py)
web/            settings and status pages
scripts/        setup.js
installer/      Windows installer (Inno Setup)
test/           unit tests
```

## Development

```
npm test
```

Building the Windows installer needs [Inno Setup 6](https://jrsoftware.org/isinfo.php), the 64-bit "embeddable" Python 3.12 zip, a Node.js `node.exe`, and a normal Python 3.12 (only used to run pip). Then:

```
powershell -File installer\build.ps1 -PythonEmbedZip <zip> -FullPython <python.exe> -NodeExe <node.exe> -Iscc <ISCC.exe>
```

The installer is written to `dist/`.

## License

[MIT](LICENSE)
