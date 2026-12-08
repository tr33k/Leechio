```
██╗     ███████╗███████╗ ██████╗██╗  ██╗██╗ ██████╗
██║     ██╔════╝██╔════╝██╔════╝██║  ██║██║██╔═══██╗
██║     █████╗  █████╗  ██║     ███████║██║██║   ██║
██║     ██╔══╝  ██╔══╝  ██║     ██╔══██║██║██║   ██║
███████╗███████╗███████╗╚██████╗██║  ██║██║╚██████╔╝
╚══════╝╚══════╝╚══════╝ ╚═════╝╚═╝  ╚═╝╚═╝ ╚═════╝
```

**A TorrentLeech addon for Stremio, with its own libtorrent streaming engine. Runs on `127.0.0.1`.**

[![Release](https://img.shields.io/github/v/release/tr33k/Leechio?style=flat-square&color=e5a13a)](../../releases/latest)
[![Downloads](https://img.shields.io/github/downloads/tr33k/Leechio/total?style=flat-square&color=e5a13a)](../../releases)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=tr33k_Leechio&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=tr33k_Leechio)
![Platform](https://img.shields.io/badge/platform-Windows%20x64-444?style=flat-square)
![Node](https://img.shields.io/badge/node-%E2%89%A518-444?style=flat-square&logo=nodedotjs&logoColor=white)
![Python](https://img.shields.io/badge/python-3.10--3.13-444?style=flat-square&logo=python&logoColor=white)
![libtorrent](https://img.shields.io/badge/libtorrent-2.x-444?style=flat-square)
[![License](https://img.shields.io/github/license/tr33k/Leechio?style=flat-square&color=444)](LICENSE)

[**Download**](../../releases/latest) · [**Wiki**](../../wiki) · [**Discussions**](../../discussions) · [**Internals**](#internals)

> [!WARNING]
> **Experimental, for educational purposes only. Use it at your own risk.**
> Use it only if you have enough upload credit and bonus points, or a VIP account. This project is unofficial and not affiliated with TorrentLeech or Stremio. You need your own account, and the tracker's rules (ratio, seeding, one account per person) still apply.

## `$ leechio --help`

Open a movie, an episode or an anime in Stremio. Leechio lists the matching releases from TorrentLeech. Pick one and it plays while it downloads, and you can seek.

| | |
|---|---|
| **Sources** | Movies, TV, season packs, boxsets, the Foreign section, anime (Kitsu ids) |
| **Playback** | Streams while downloading; seeking moves the download to where you are |
| **Seeding** | Keeps seeding what you played, across restarts; speed, time and ratio limits |
| **Login** | Password, or `tluid` / `tlpass` cookies for accounts with 2FA |
| **Secrets** | AES-256-GCM on your disk; the addon URL holds only a random token |
| **Setup** | One installer with Node.js and Python bundled; no admin rights |

## Quick start

1. Download `Leechio-Setup.exe` from [Releases](../../releases/latest) and run it. It is not code-signed, so on the SmartScreen prompt choose **More info**, then **Run anyway**.
2. Start **Leechio** from the Start menu. Enter your login and RSS key, then press **Install in Stremio**.
3. In the **Stremio desktop app**, open **Addons**, paste the copied address into the search box and press **Install**.

```
http://127.0.0.1:7000/<random token>/manifest.json
```

Stremio's website cannot add plain `http` addresses, so use the desktop app.

<details>
<summary><b>Run from source</b></summary>

You need Node.js 18+ and Python 3.10 to 3.13 (3.12 is the safe choice, because newer versions often have no libtorrent package yet).

```sh
git clone https://github.com/tr33k/Leechio.git
cd Leechio
npm run setup     # once: Python venv with libtorrent
npm start         # http://127.0.0.1:7000/configure
```

</details>

## Internals

### Why not Stremio's own engine?

It gets no peers from TorrentLeech: private trackers keep a list of allowed clients, and Stremio's engine is not on it, while stock libtorrent is. So Leechio ships a small engine built on **unmodified** libtorrent.

### Architecture

```mermaid
flowchart LR
    S[Stremio desktop] -->|stream + Range requests| A["Addon<br/>Node.js :7000"]
    A -->|search, .torrent| T[(TorrentLeech)]
    A -->|title lookup| M[(Cinemeta / Kitsu)]
    A -->|local HTTP| E["Engine<br/>Python + libtorrent :7100"]
    E <-->|BitTorrent :51999| P((Peers))
    E --> D[(Disk)]
```

### Piece scheduling

A torrent client likes rare pieces in any order. A video player wants *these* bytes, *now*.

| Moment | What the engine does |
|---|---|
| Start or seek | Everything goes to the pieces covering the next 8 MB, with deadlines |
| Opening a file | Also fetches the end of the file, where an `.mkv` keeps its index |
| Playing | Deadlines on an 8 MB window; read-ahead capped at 512 MB |
| First bytes | Passed to the player block by block, before the piece is hash-checked |
| Player closed | Downloading stops after 3 s; what is on disk keeps seeding |
| Season pack | Only the file you play is downloaded |

A bad block from a peer could cause a brief glitch in those unchecked first bytes. The piece is still verified and fetched again for the copy on disk. `ENGINE_PARTIAL=0` plays only verified data.

DHT, LSD, UPnP and NAT-PMP are off, and the peer id and user agent are libtorrent's defaults.

### Seeding

Everything you play stays loaded and uploads what it has, even a partial download, including after a restart. It ends only when you **Stop sharing** or **Delete** it on the `/status` page, or when it reaches a limit set on the settings page:

| Limit | Meaning |
|---|---|
| Upload speed | Cap for all torrents together |
| Seed for | Hours, days or weeks a torrent is kept seeding |
| Stop at ratio | Uploaded divided by downloaded |

`0` means no limit, which is the default. Nothing is stopped while you are watching it, playing a stopped title puts it back to seeding, and **Resume sharing** seeds it with no limit.

A tracker lists you as **seeding** only once you have the whole torrent. After watching part of a film, or one episode of a season pack, it lists you as **leeching** while you upload what you have. **Download full copy** on the `/status` page fetches the rest, after checking there is room on disk. Limits wait until that download is done.

### Matching

- **Movies:** TorrentLeech's IMDb index, plus name searches for untagged releases.
- **Episodes:** single releases and packs. Each candidate's `.torrent` is opened to confirm the episode is really inside.
- **Anime:** TorrentLeech tags it with AniList ids, so Kitsu ids are mapped across. Groups number episodes differently, and all three schemes are understood:

```
[Group] Show S2 - 09          episode within the season
Show S02E09                   IMDb / TVDB numbering
[Group] Show - 1179           absolute
```

### Security model

- Settings live in `data/users.json`, sealed with AES-256-GCM. The key, `data/secret.key`, never leaves the machine.
- Stremio syncs addon addresses to its servers. Yours holds a random token, never a login or RSS key. Still keep it private.
- The passkeyed tracker URL stays with the engine; play links given to Stremio contain no passkey. To seed after a restart, the engine keeps it in `engine/downloads/.state`, as any torrent client does, so don't share that folder.
- Listens on `127.0.0.1` only. Setup and status pages refuse other machines.
- Cinemeta and Kitsu receive only the title's id.

## Configuration

All optional.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `7000` | Addon port |
| `HOST` | `127.0.0.1` | Interface to listen on |
| `TL_DATA_DIR` | `./data` | Where the encrypted settings are kept |
| `TL_PYTHON` | auto | Python interpreter for the engine |
| `ENGINE_PORT` | `7100` | Engine port (local) |
| `ENGINE_URL` | none | Use an engine you run yourself |
| `ENGINE_DIR` | `./engine/downloads` | Where video data is written |
| `ENGINE_LISTEN_PORT` | `51999` | BitTorrent port |
| `ENGINE_BUFFER_MB` | `512` | Read-ahead past the playback position |
| `ENGINE_PARTIAL` | `1` | `0` waits for each piece to be checked |

Local pages: `/configure` for settings, and `/status` to search, sort and manage what is downloading and seeding.

## Known limits

- **This computer only.** TVs and phones cannot use it: Stremio refuses plain `http` addons on other machines.
- **Cold starts can be slow.** A title with few seeders may take up to a minute to show a frame.
- **Seeding needs your PC on.** Mind hit-and-run rules, above all before setting a limit or deleting a title. [More in the wiki](../../wiki/Seeding-and-ratio).
- **Disk use grows.** Nothing is cleaned up by itself; delete titles on the `/status` page.
- **Unofficial endpoints.** TorrentLeech has no public API, so a change to the site can break searching. See `src/torrentleech.js`.

Forwarding TCP port 51999 on your router helps peers reach you. It works without it.

## Development

```sh
npm test
```

<details>
<summary><b>Project layout</b></summary>

```
src/
├── index.js          entry point
├── server.js         routes
├── streams.js        stream list for a movie, episode or anime
├── anime.js          Kitsu ids and anime episode numbering
├── torrentleech.js   tracker client
├── release.js        matching release names to titles
├── files.js          choosing the file inside a torrent
├── settings.js       what can be configured
├── store.js          encrypted settings
└── engine/           client for the Python engine, Python discovery
engine/engine.py      the streaming engine
web/                  settings and status pages
installer/            Windows installer (Inno Setup)
scripts/  test/       setup and unit tests
```

</details>

<details>
<summary><b>Build the installer</b></summary>

You need [Inno Setup 6](https://jrsoftware.org/isinfo.php), the 64-bit embeddable Python 3.12 zip, a `node.exe`, and a normal Python 3.12 (only to run pip).

```powershell
powershell -File installer\build.ps1 -PythonEmbedZip <zip> -FullPython <python.exe> -NodeExe <node.exe> -Iscc <ISCC.exe>
```

The result is written to `dist/`.

</details>

## Author

[![author](https://img.shields.io/badge/author-tr33k-blue?style=for-the-badge&logo=github)](https://github.com/tr33k)
## License

[MIT](LICENSE)
