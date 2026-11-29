# ioBroker.sonos-radio

ioBroker adapter: web radio on Sonos speakers with a touch page for VIS-2 (owner's Windows
touch PC, same setup as ioBroker.livecam's camera wall). Local UPnP/SOAP on port 1400, no cloud,
no dependency on the sonos adapter.

## Layout

- `main.js` – adapter: station table, `rooms.<id>.{station,playing,volume,title,group,online}`,
  writes from ioBroker -> Radio commands, `info.pageUrl`.
- `lib/sonos.js` – `SonosPlayer`: SOAP calls (AVTransport, RenderingControl, ZoneGroupTopology,
  ContentDirectory), topology (skips Invisible bonded subs/surrounds), favorites (FV:2),
  now playing (`r:streamContent`). `radioUri`: http -> `x-rincon-mp3radio://`, https unchanged.
- `lib/discovery.js` – SSDP search for ZonePlayer.
- `lib/radio.js` – `Radio`: rooms from topology (any reachable player or discovery), serialized
  commands, polling. Source per station: Sonos favorite with same/containing name first, then URL.
  Play: lead room leaves its group if it is a member, unselected members of its group leave, then
  SetAVTransportURI + Play, other rooms join with `x-rincon:<uuid>`. Stop: member leaves group,
  lead with other members hands the group over (BecomeCoordinatorOfStandaloneGroup) then stops.
  Command errors are shown on the page, so they are German.
- `lib/server.js`, `lib/page.js` – `/radio` touch page (room chips, station tiles, volume rows),
  `/status`, `/ws` (status push, play/stop/volume commands).
- `test/` – `node --test` against `test/fake-sonos.js` (simulated household: only coordinators
  accept URI/Play -> 800, Stop without URI -> 701, group hand-over).

## Field status

- Owner's rooms: Fernsehzimmer, Küche, Terrasse. Stations: Radio 88.6, Ö3, Kronehit, Welle 1,
  Antenne Kärnten. Default stream URLs come from public lists and were not verifiable from the
  build environment; Sonos favorites are the recommended source.
- Not yet tested against real Sonos hardware.

- 0.2.0: owner's living room Sonos is a soundbar; the radio started with the loud TV volume -> config `startVolumes`
  [{room (name/id, '' or * = all), volume, mode max (only turn down) | fixed}]; `Radio._startVolume()` in play() before
  SetAVTransportURI for every target room that is not already playing one of our stations (station change keeps it).
- 0.2.1: owner saw cryptic text as station while the TV ran -> `sourceName(uri)` in sonos.js: x-sonos-htastream = Fernseher,
  x-rincon-stream = Line-In, x-sonos-vli/airplay = AirPlay / Bluetooth; nowPlaying returns that name, no title.

- 0.3.0: owner asked for WiiM in the radio tile -> `lib/wiim.js` `WiimPlayer` (LinkPlay HTTP API `/httpapi.asp?command=`: https with
  own cert first, http fallback, remembered; getStatusEx name, getPlayerStatus status/vol/Title/Artist hex -> `unhex()`, cached 1 s,
  setPlayerCmd:play:<url> (only & and # escaped), stop, vol; `lastUri` -> nowPlaying uri = radioUri(lastUri) for station matching).
  Config table `wiim` [{name, host}]. Radio: WiiM rooms (`wiim: true`, uuid/coordinator `wiim:<host>`, player kept per host,
  online = answers each round), Sonos topology failure tolerated when WiiM exist, WiiM hosts never used as Sonos topology
  candidates (a WiiM answered the SOAP request with an empty list -> all Sonos rooms went offline), play() splits targets (WiiM
  need station.url, start volume, no grouping), stop() -> WiiM stop. Tests with a fake LinkPlay server (http); https checked once
  in the scratchpad (self-signed). Not yet with the owner's WiiM.
- 0.4.0: owner asked to control the WiiM playlists from SmartView -> WiimPlayer `presets()` (getPresetInfo preset_list
  {number, name (maybe hex), source}, 1-20), `playPreset(n)` (MCUKeyShortClick:n), `control(next|prev|pause|resume)`;
  Radio loads presets every 10 min, `playPreset()` / `control()`, status `wiim`, `presets`, `preset` (lastPreset; its name becomes
  stationName while playing); main `wiimObjects()` creates `rooms.<id>.preset` (number, states 0 '–' + presets) and `.control`
  (string, reset to '' after the command). getPresetInfo / MCUKeyShortClick taken from the WiiM HTTP API description, not yet
  checked on the owner's WiiM.
- 0.5.0: owner asked for the same with Sonos -> sonos.js `favorites()` now keeps containers (`queue: true`: x-rincon-cpcontainer,
  savedqueues.rsq or upnp:class object.container), `playlists()` (Browse SQ:, own playlistContainer metadata), `playQueue()`
  (RemoveAllTracksFromQueue, AddURIToQueue, x-rincon-queue:<uuid>#0, Play), next/previous/pause. Radio `_sonosPresets()` (favorites +
  playlists, deduped by name, max 40, every 10 min, household wide), `_presetsOf(r)`, playPreset() for Sonos (room leaves a group it is
  member of; queue or SetAVTransportURI), lastPreset from the current URI (also after restarts, not for queue), control() on the group
  leader; `_favoriteFor()` uses only non-queue favorites (a station must never start a playlist). main `presetObjects()` for every room
  with presets. Fake Sonos: queue, Next/Previous/Pause, SQ: browse. Not yet on the owner's Sonos.

## Conventions

- UI texts and README in German, code and comments in English.
- Bump `version` in both `package.json` and `io-package.json` and add a `news` entry.
- Install on the ioBroker host: `iobroker url https://github.com/andreaslampl/ioBroker.sonos-radio`.
- Run `npm test` before committing.
- Don't put the owner's IP addresses in the repository (use x.x.x.x / 192.168.1.x examples).
