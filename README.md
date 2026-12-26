# Sonos Control

A Windows app to control Sonos speakers on your home network. No Sonos account and no cloud: the app talks directly to the speakers over the local network.

The interface is in Dutch.

## Features

- All rooms and groups with what's playing, including album art
- Play/pause, next/previous, shuffle, repeat and seeking
- Group volume and per-room volume, mute
- Group and ungroup rooms
- Play Sonos favorites (radio, Spotify playlists, …): play now, play next or add to the end of the queue; remove favorites
- Queue: see what's next, jump to a track, drag to reorder, remove tracks, clear the queue or save it as a Sonos playlist
- Browse Sonos playlists and the music library (shared folders/NAS), and delete Sonos playlists
- Radio search: find stations (via TuneIn), play them and save them as Sonos favorites
- **Radio with album art**: while a station plays, the app looks up the cover and album of the current song (via Deezer) and shows it together with the station. Choose one of four layouts in the settings: cover with station stamp, station on top with recently played songs, station in the spotlight, or stacked cards
- **Your own home screen**: collapse any card (queue included) with the arrow by its title, and use *Startscherm indelen* to reorder cards (drag or arrows) and turn them on or off. Saved per device
- **Home screen cards**: *Snelknoppen* (your most used or pinned favourites as big buttons), *Alle kamers* (what every room plays, with play/pause and volume), *Recent gespeeld* (replay a recent station or track with one click) and *Jouw luistergedrag* (your top artists, tracks and listening per day, filtered by everything, music you chose yourself or radio, plus a *Wrapped* button that turns the selection into a story-style look back with your top artists, songs, stations and listening type). The listening history is kept only on your own computer, for up to one year, and can be wiped from the card
- **This PC as a room** (*Deze pc*): play radio on the speakers or headphones of your PC, and Spotify through the Spotify desktop app (Spotify Connect, Premium). Spotify's music can only be played by Spotify's own player, so Sonos Control starts the Spotify app hidden in the background when needed and you control everything from Sonos Control (optional: close Spotify again when you quit). *Verder op deze pc* takes what a Sonos room is playing (radio or Spotify) and continues it on the PC; *Naar Sonos* sends it back. What you play on the PC counts toward your listening stats and Wrapped as well. The PC is not a real Sonos speaker: it only exists in this app and does not play in sync with your speakers. Can be turned off in the settings
- **Spotify**: every song and artist in the listening stats, recently played, radio history and artist info has a menu to open it in Spotify (the app when installed, otherwise the web player). Optionally connect your own Spotify account (your own free Client ID from the Spotify developer dashboard; Spotify requires the app owner to have Premium and allows up to 5 users per Client ID) to browse your playlists, Liked Songs, saved albums, followed artists and your top tracks, and to play any song on Sonos. Playback goes through the Spotify account that is already linked in Sonos, not Spotify Connect
- **Song facts**: release year, tempo (BPM) and chart history under the title: Dutch Top 40, Single Top 100, Flemish Ultratop 50 and the NPO Radio 2 Top 2000 (with a chart of its positions per year). Taken from the Dutch Wikipedia, Wikidata, MusicBrainz and Deezer; can be turned off in the settings
- **Moving background**: a living background made from the colours of the album art, or a muted 10-second loop from the official music video (falls back to the living cover when there is no clip). Choose it in the settings, or turn it off
- Scenes such as "Morning" or "Everything off": group rooms, set the volume and start a favorite in one click, with an optional global hotkey and a tray entry
- Sleep timer (15 minutes to 1.5 hours)
- Sound settings per speaker: bass, treble, loudness, plus night mode and speech enhancement on soundbars
- Alarms: create, edit, delete and switch Sonos alarms on or off
- **Lyrics** for the current track (via [LRCLIB](https://lrclib.net)), scrolling along with the music when timed lyrics are available; click a line to jump there; the current line stays centred. On radio the position is estimated from when the song started (click the line you hear to correct it; the correction is remembered per station); when lyrics can't follow along, the app says so. Choose how to show them: below the player, over the album art, full screen, and/or the current line in the mini player
- **Music videos in the app**: the official clip (found via Wikidata, or via the YouTube Data API with your own free key) plays muted alongside Sonos and pauses when Sonos pauses. No clip found? Search YouTube in a separate, muted window
- **Artist info**: click the artist name for a photo, biography (Wikipedia), members, genres, popular tracks, similar artists, links and concerts. Upcoming concerts appear in the app with your own free Ticketmaster key; otherwise there are links to Songkick, Bandsintown and Ticketmaster
- **PC audio to Sonos**: play everything you hear on the PC on a Sonos room (about 2 seconds delay, so not for video)
- System info per speaker (model, software, Wi-Fi band and channel, network traffic), based on the speaker's `/support/review` page
- **Live updates**: changes made in the Sonos app or on the speaker show up immediately
- **Mini player**: minimise the window and a small always-on-top player appears (drag it anywhere; scroll for volume)
- **Tray icon** with playback controls; optionally keeps running when you close the window
- **Media keys** on your keyboard control Sonos (optionally the volume keys too)
- **Windows media controls** (optional): Sonos shows up in the Windows volume flyout and lock screen
- **Taskbar buttons**: previous, play/pause and next in the taskbar thumbnail
- **Notifications** on a new track (optional)
- **Start with Windows** (starts hidden in the tray)
- **Automatic updates** from GitHub releases
- Keyboard: space = play/pause, ↑/↓ = volume

## Install

Download `Sonos-Control-Setup-x.y.z.exe` from the [latest release](https://github.com/wjvdmeerathome/sonos-control/releases/latest) and run it.
Windows SmartScreen may warn because the installer is not code-signed: choose *More info* → *Run anyway*.

On first start Windows Firewall asks whether Sonos Control may use the network. Allow it on private networks: the speakers use that connection to send live updates. Without it the app still works, but refreshes every 2 seconds instead.

## Settings

Open the gear icon in the app, or right-click the tray icon:

| Setting | Default |
|---|---|
| Mini player when minimised | on |
| Media keys control Sonos | on |
| Volume keys control Sonos | off |
| Windows media controls | off |
| Notification on new track | off |
| Start with Windows | off |
| Close to tray | on |

Scenes are stored in `%APPDATA%\sonos-control\scenes.json`, optional API keys (YouTube, Ticketmaster) in `prefs.json` in the same folder.

Speakers not found? Create `%APPDATA%\sonos-control\config.json` with fixed IP addresses:

```json
{ "speakers": ["192.168.1.20"] }
```

## How it works

`server.js` finds speakers via SSDP (falling back to a scan of the local /24 subnet on port 1400), talks UPnP/SOAP to them and subscribes to their UPnP events. The windows receive updates over Server-Sent Events. The Electron app (`electron/`) runs that server in-process (port 8421) and adds the windows, tray, media keys, notifications, scene hotkeys and updater.

PC audio: a hidden window captures the Windows audio output (loopback), encodes it to MP3 with [lamejs](https://github.com/zhuker/lamejs) and the app serves it on the local network (port 8431, the same port the speakers use for live updates). The speaker plays it as an internet radio stream.

Windows media controls: the main window registers a media session with a silent looping sound that only runs while Sonos is playing, so the PC can still go to sleep.

## Development

```
npm install
npm start            # run the app
npm run smoke        # smoke test: main window, live connection, settings, mini player, close to tray
npx electron test/media.js      # lyrics display modes, video player, artist info, mini player lyric line (plays nothing)
npx electron test/features.js   # scenes + hotkeys, notifications, PC audio, Windows media controls (mutes the speaker during the test)
npm run dist         # build the installer in dist/
```

Web version only, without Electron: `node server.js` and open <http://localhost:8420> (or double-click `Sonos.cmd`; stop with `Stop.cmd`). Set `PORT` to change the port and `SONOS_DEBUG=1` to log incoming speaker events. To use it from a phone, start it with `HOST=0.0.0.0` and open `http://<pc-ip>:8420` — there is no password, so only do this on your own home network.

## Disclaimer

Sonos Control is an independent project. It is not made by, on behalf of, in cooperation with or endorsed by Sonos, Inc. Sonos and Sonos product names are trademarks of Sonos, Inc., used here only to describe which devices this software works with.

The software is provided "as is", without warranty of any kind; use at your own risk. The installer shows the full license agreement ([build/license.txt](build/license.txt)).

## License

MIT. The installer includes [lamejs](https://github.com/zhuker/lamejs) (LGPL-3.0) as an unmodified, separate file for the PC audio feature.
