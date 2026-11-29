'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { fakeHousehold } = require('./fake-sonos');
const { SonosPlayer, radioUri } = require('../lib/sonos');
const { Radio, norm } = require('../lib/radio');
const { RadioServer } = require('../lib/server');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const STATIONS = [
    { name: 'Radio 88.6', url: 'http://radio886.at/streams/radio_88.6/mp3' },
    { name: 'Ö3', url: 'https://orf-live.ors-shoutcast.at/oe3-q2a' },
    { name: 'Kronehit', url: 'http://onair.krone.at/kronehit.mp3' },
];
const FAVORITES = [
    { title: 'Hitradio Ö3', uri: 'x-sonosapi-stream:s8007?sid=254&flags=8224&sn=0', meta: '<DIDL-Lite><item><dc:title>Hitradio Ö3</dc:title></item></DIDL-Lite>' },
    { title: 'Spotify Chill', uri: 'x-rincon-cpcontainer:1006206cspotify%3aplaylist%3a37i9?sid=9&flags=8300&sn=1', meta: '<DIDL-Lite><item><dc:title>Spotify Chill</dc:title><upnp:class>object.container.playlistContainer</upnp:class></item></DIDL-Lite>' },
];

async function until(fn, ms = 5000) {
    const end = Date.now() + ms;
    while (!(await fn())) {
        if (Date.now() > end) {
            throw new Error('timeout');
        }
        await new Promise(r => setTimeout(r, 20));
    }
}

async function setup(t, options = {}) {
    const house = await fakeHousehold(['Fernsehzimmer', 'Küche', 'Terrasse'], { favorites: FAVORITES });
    const radio = new Radio({ stations: STATIONS, hosts: [house.get('Küche').host], log: quiet, pollInterval: 100000, ...options });
    t.after(async () => {
        radio.close();
        await house.close();
    });
    await radio.start();
    return { house, radio };
}

test('helpers: stream URIs and loose names', () => {
    assert.equal(radioUri('http://onair.krone.at/kronehit.mp3'), 'x-rincon-mp3radio://onair.krone.at/kronehit.mp3');
    assert.equal(radioUri('https://a.b/c'), 'https://a.b/c');
    assert.equal(norm('Hitradio Ö3'), 'hitradiooe3');
    assert.equal(norm('Radio 88,6'), norm('radio 88.6'));
});

test('player: topology without bonded subs, favorites (playlists marked for the queue)', async t => {
    const house = await fakeHousehold(['Küche', 'Terrasse'], { favorites: FAVORITES });
    t.after(() => house.close());
    const p = new SonosPlayer(house.get('Küche').host);
    const rooms = await p.topology();
    assert.deepEqual(rooms.map(r => r.name).sort(), ['Küche', 'Terrasse']);
    assert.equal(rooms.find(r => r.name === 'Terrasse').host, house.get('Terrasse').host);
    const fav = await p.favorites();
    assert.deepEqual(fav, [
        { title: 'Hitradio Ö3', uri: FAVORITES[0].uri, metadata: FAVORITES[0].meta },
        { title: 'Spotify Chill', uri: FAVORITES[1].uri, metadata: FAVORITES[1].meta, queue: true },
    ]);
    assert.equal((await p.deviceInfo()).roomName, 'Küche');
});

test('play in two rooms together, status, stop one room', async t => {
    const { house, radio } = await setup(t);
    assert.deepEqual(radio.status().rooms.map(r => r.id), ['fernsehzimmer', 'kueche', 'terrasse']);

    await radio.play(['kueche', 'terrasse'], 'kronehit');
    const kueche = house.get('Küche'), terrasse = house.get('Terrasse');
    assert.equal(kueche.uri, 'x-rincon-mp3radio://onair.krone.at/kronehit.mp3');
    assert.match(kueche.meta, /<dc:title>Kronehit<\/dc:title>/);
    assert.equal(kueche.state, 'PLAYING');
    assert.equal(terrasse.coordinator, kueche.uuid);

    const st = radio.status();
    const room = id => st.rooms.find(r => r.id === id);
    assert.equal(room('kueche').playing, true);
    assert.equal(room('terrasse').playing, true);
    assert.equal(room('terrasse').station, 'kronehit');
    assert.equal(room('terrasse').stationName, 'Kronehit');
    assert.equal(room('kueche').title, 'ABBA - Waterloo');
    assert.deepEqual(room('kueche').group, ['Terrasse']);
    assert.equal(room('fernsehzimmer').playing, false);

    // Terrasse off, Küche keeps playing
    await radio.stop(['terrasse']);
    assert.equal(terrasse.coordinator, terrasse.uuid);
    assert.equal(kueche.state, 'PLAYING');
    assert.equal(radio.status().rooms.find(r => r.id === 'terrasse').playing, false);
});

test('stopping the lead room hands the group over', async t => {
    const { house, radio } = await setup(t);
    await radio.play(['kueche', 'terrasse'], 'kronehit');
    await radio.stop(['kueche']);
    assert.equal(house.get('Küche').state, 'STOPPED');
    assert.equal(house.get('Terrasse').state, 'PLAYING');
    assert.equal(radio.status().rooms.find(r => r.id === 'terrasse').station, 'kronehit');
});

test('a Sonos favorite with the name wins over the URL; a grouped room is taken out first', async t => {
    const { house, radio } = await setup(t);
    await radio.play(['kueche', 'fernsehzimmer'], 'radio_88_6');
    // Fernsehzimmer is now a member of the Küche group; playing Ö3 there alone must work
    await radio.play(['fernsehzimmer'], 'Ö3');
    const tv = house.get('Fernsehzimmer');
    assert.equal(tv.coordinator, tv.uuid);
    assert.equal(tv.uri, FAVORITES[0].uri);
    assert.equal(tv.meta, FAVORITES[0].meta);
    assert.equal(house.get('Küche').uri, 'x-rincon-mp3radio://radio886.at/streams/radio_88.6/mp3');
    const st = radio.status().rooms;
    assert.equal(st.find(r => r.id === 'fernsehzimmer').station, 'oe3');
    assert.equal(st.find(r => r.id === 'kueche').station, 'radio_88_6');
});

test('volume, unknown station, rooms found by network search', async t => {
    const house = await fakeHousehold(['Küche'], {});
    t.after(() => house.close());
    const radio = new Radio({ stations: STATIONS, log: quiet, pollInterval: 100000, discoverFn: async () => [house.get('Küche').host] });
    t.after(() => radio.close());
    await radio.start();
    await radio.setVolume('kueche', 35);
    assert.equal(house.get('Küche').volume, 35);
    await assert.rejects(radio.play(['kueche'], 'Bayern 3'), /Unbekannter Sender/);
    await assert.rejects(radio.play([], 'kronehit'), /Kein Raum/);
    // resume plays the last station of the room again
    await radio.play(['kueche'], 'kronehit');
    await radio.stop(['kueche']);
    await radio.resume('kueche');
    assert.equal(house.get('Küche').state, 'PLAYING');
});

test('web page and WebSocket commands', async t => {
    const { house, radio } = await setup(t);
    const server = new RadioServer({ radio, log: quiet });
    const { port } = await server.listen(0, '127.0.0.1');
    t.after(() => server.close());

    const html = await (await fetch(`http://127.0.0.1:${port}/radio`)).text();
    assert.match(html, /"name":"Kronehit"/);
    new Function(html.match(/<script>([\s\S]*)<\/script>/)[1]); // page script parses

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs = [];
    ws.on('message', d => msgs.push(JSON.parse(d.toString())));
    t.after(() => ws.close());
    await until(() => msgs.length > 0);
    assert.equal(msgs[0].type, 'status');

    ws.send(JSON.stringify({ type: 'play', station: 'kronehit', rooms: ['terrasse'] }));
    await until(() => msgs.some(m => m.type === 'status' && m.rooms.find(r => r.id === 'terrasse').playing));
    assert.equal(house.get('Terrasse').state, 'PLAYING');

    ws.send(JSON.stringify({ type: 'volume', room: 'terrasse', volume: 44 }));
    await until(() => house.get('Terrasse').volume === 44);

    ws.send(JSON.stringify({ type: 'play', station: 'kronehit', rooms: ['keller'] }));
    await until(() => msgs.some(m => m.type === 'error'));
    assert.match(msgs.find(m => m.type === 'error').message, /Unbekannter Raum/);
});

test('start volume: set before playing when the room comes from TV / silence, kept when changing the station', async t => {
    const { house, radio } = await setup(t, {
        startVolumes: [
            { room: 'Fernsehzimmer', volume: 18, mode: 'max' },
            { room: '*', volume: 25, mode: 'fixed' },
        ],
    });
    const tv = house.get('Fernsehzimmer');
    tv.volume = 55; // TV was loud
    house.get('Küche').volume = 10;
    await radio.play(['fernsehzimmer'], 'Kronehit');
    assert.equal(tv.volume, 18);
    const order = tv.calls.filter(c => /SetVolume|SetAVTransportURI|Play/.test(c));
    assert.ok(order.indexOf('SetVolume') < order.indexOf('SetAVTransportURI'), 'volume first, then the station');
    // listener turns it up, changes the station: volume stays
    await radio.setVolume('fernsehzimmer', 30);
    await radio.refresh();
    await radio.play(['fernsehzimmer'], 'Radio 88.6');
    assert.equal(tv.volume, 30);
    // "at most": a quieter room is not turned up; "fixed" for all other rooms sets exactly
    await radio.stop(['fernsehzimmer']);
    await radio.refresh();
    tv.volume = 12;
    await radio.play(['fernsehzimmer', 'kueche'], 'Ö3');
    assert.equal(tv.volume, 12);
    assert.equal(house.get('Küche').volume, 25);
});

test('TV / line-in sources get plain names instead of device ids', () => {
    const { sourceName } = require('../lib/sonos');
    assert.equal(sourceName('x-sonos-htastream:RINCON_000E58123456:spdif'), 'Fernseher');
    assert.equal(sourceName('x-rincon-stream:RINCON_000E58123456'), 'Line-In');
    assert.equal(sourceName('x-rincon-mp3radio://radio886.at/streams/radio_88.6/mp3'), '');
});

/** fake WiiM: LinkPlay HTTP API on http (the player falls back from https) */
async function fakeWiim(name) {
    const http = require('node:http');
    const w = { name, status: 'stop', vol: 30, url: '', cmds: [] };
    const hex = s => Buffer.from(s, 'utf8').toString('hex');
    w.server = http.createServer((req, res) => {
        const cmd = decodeURIComponent(new URL(req.url, 'http://x').searchParams.get('command') || '');
        w.cmds.push(cmd);
        let body = 'OK';
        if (cmd === 'getStatusEx') {
            body = JSON.stringify({ DeviceName: name, uuid: 'FF31F09E1A5A' });
        } else if (cmd === 'getPlayerStatus') {
            body = JSON.stringify({ status: w.status, vol: String(w.vol), mode: '10', Title: w.status === 'play' ? hex('Song im Radio') : '', Artist: w.status === 'play' ? hex('Künstler') : '', Album: '' });
        } else if (cmd.startsWith('setPlayerCmd:play:')) {
            w.url = cmd.slice('setPlayerCmd:play:'.length);
            w.status = 'play';
        } else if (cmd === 'setPlayerCmd:stop') {
            w.status = 'stop';
        } else if (cmd === 'getPresetInfo') {
            body = JSON.stringify({ preset_num: 3, preset_list: [{ number: 1, name: 'Ö3', source: 'TuneIn' }, { number: 3, name: 'Morgen-Playlist', source: 'Spotify' }, { number: 2, name: hex('Chillout'), source: 'Tidal' }] });
        } else if (cmd.startsWith('MCUKeyShortClick:')) {
            w.preset = Number(cmd.split(':')[1]);
            w.status = 'play';
        } else if (['setPlayerCmd:next', 'setPlayerCmd:prev', 'setPlayerCmd:pause', 'setPlayerCmd:resume'].includes(cmd)) {
            w.last = cmd;
            w.status = cmd.endsWith('pause') ? 'pause' : 'play';
        } else if (cmd.startsWith('setPlayerCmd:vol:')) {
            w.vol = Number(cmd.split(':')[2]);
        } else {
            body = 'unknown command';
        }
        res.end(body);
    });
    await new Promise(r => w.server.listen(0, '127.0.0.1', r));
    w.host = `127.0.0.1:${w.server.address().port}`;
    return w;
}

test('WiiM: own room, plays the stream URL, volume, stop, title (hex), start volume, together with Sonos', async t => {
    const w = await fakeWiim('WiiM Pro Bad');
    t.after(() => w.server.close());
    const { house, radio } = await setup(t, { wiim: [{ name: '', host: w.host }], startVolumes: [{ room: '*', volume: 20, mode: 'max' }] });
    const st = radio.status();
    const bad = st.rooms.find(r => r.name === 'WiiM Pro Bad');
    assert.ok(bad && bad.online);
    assert.equal(bad.id, 'wiim_pro_bad');
    // Sonos kitchen + WiiM bath at once: Sonos gets its favorite, WiiM the stream URL
    await radio.play(['kueche', 'wiim_pro_bad'], 'oe3');
    assert.equal(w.url, 'https://orf-live.ors-shoutcast.at/oe3-q2a');
    assert.equal(w.vol, 20, 'start volume (was 30)');
    assert.equal(house.get('Küche').state, 'PLAYING');
    await radio.refresh();
    const now = radio.status().rooms.find(r => r.id === 'wiim_pro_bad');
    assert.equal(now.playing, true);
    assert.equal(now.station, 'oe3');
    assert.equal(now.title, 'Künstler - Song im Radio');
    assert.deepEqual(now.group, []);
    await radio.setVolume('wiim_pro_bad', 44);
    assert.equal(w.vol, 44);
    // switching station keeps the volume
    await radio.play(['wiim_pro_bad'], 'kronehit');
    assert.equal(w.vol, 44);
    assert.equal(w.url, 'http://onair.krone.at/kronehit.mp3');
    await radio.stop(['wiim_pro_bad']);
    assert.equal(w.status, 'stop');
    assert.equal(house.get('Küche').state, 'PLAYING', 'Sonos untouched');
    // WiiM gone: offline, Sonos still works
    w.server.close();
    w.server.closeAllConnections();
    await radio.refresh();
    assert.equal(radio.status().rooms.find(r => r.id === 'wiim_pro_bad').online, false);
    await assert.rejects(radio.play(['wiim_pro_bad'], 'oe3'), /nicht erreichbar/);
});

test('WiiM: presets of the WiiM app (playlists) and next / pause', async t => {
    const w = await fakeWiim('WiiM Amp');
    t.after(() => w.server.close());
    const radio = new Radio({ stations: STATIONS, wiim: [{ name: 'Wohnzimmer', host: w.host }], log: quiet, pollInterval: 100000, discoverFn: async () => [] });
    t.after(() => radio.close());
    await radio.start();
    const room = radio.status().rooms[0];
    assert.deepEqual(room.presets, [{ n: 1, name: 'Ö3' }, { n: 2, name: 'Chillout' }, { n: 3, name: 'Morgen-Playlist' }]);
    await radio.playPreset('wohnzimmer', 3);
    assert.equal(w.preset, 3);
    const now = radio.status().rooms[0];
    assert.equal(now.playing, true);
    assert.equal(now.preset, 3);
    assert.equal(now.stationName, 'Morgen-Playlist');
    await radio.control('wohnzimmer', 'next');
    assert.equal(w.last, 'setPlayerCmd:next');
    await radio.control('wohnzimmer', 'pause');
    assert.equal(radio.status().rooms[0].playing, false);
    await assert.rejects(radio.playPreset('wohnzimmer', 9), /gibt es nicht/);
    await assert.rejects(radio.control('wohnzimmer', 'reboot'), /Unbekannter Befehl/);
    // a station from the list afterwards: no preset any more
    await radio.play(['wohnzimmer'], 'oe3');
    assert.equal(radio.status().rooms[0].preset, 0);
});

test('Sonos: favorites + Sonos playlists as presets (playlists via the queue), next / pause', async t => {
    const { house, radio } = await setup(t);
    const room = radio.status().rooms.find(r => r.id === 'kueche');
    assert.deepEqual(room.presets, [{ n: 1, name: 'Hitradio Ö3' }, { n: 2, name: 'Spotify Chill' }, { n: 3, name: 'Party Mix' }]);
    // a radio favorite plays directly
    await radio.playPreset('kueche', 1);
    assert.equal(house.get('Küche').uri, FAVORITES[0].uri);
    assert.equal(radio.status().rooms.find(r => r.id === 'kueche').preset, 1);
    // a Spotify playlist favorite: queue
    await radio.playPreset('kueche', 2);
    const k = house.get('Küche');
    assert.deepEqual(k.queue, [FAVORITES[1].uri]);
    assert.equal(k.uri, `x-rincon-queue:${k.uuid}#0`);
    assert.equal(k.state, 'PLAYING');
    let st = radio.status().rooms.find(r => r.id === 'kueche');
    assert.equal(st.preset, 2);
    assert.equal(st.stationName, 'Spotify Chill');
    // Sonos playlist
    await radio.playPreset('terrasse', 3);
    assert.deepEqual(house.get('Terrasse').queue, ['file:///jffs/settings/savedqueues.rsq#3']);
    // next / pause go to the leader of the group
    await radio.play(['kueche', 'terrasse'], 'kronehit');
    await radio.control('terrasse', 'next');
    assert.equal(house.get('Küche').last, 'Next');
    await radio.control('kueche', 'pause');
    st = radio.status().rooms.find(r => r.id === 'terrasse');
    assert.equal(st.playing, false);
    assert.equal(st.preset, 0, 'station from the list: no preset');
    // a station is never matched to a playlist favorite
    assert.equal(radio._favoriteFor({ name: 'Chill' }), null);
});

test('WiiM only (no Sonos in the house): rooms work, no discovery error', async t => {
    const w = await fakeWiim('WiiM Mini');
    t.after(() => w.server.close());
    const radio = new Radio({ stations: STATIONS, wiim: [{ name: 'Büro', host: w.host }], log: quiet, pollInterval: 100000, discoverFn: async () => [] });
    t.after(() => radio.close());
    await radio.start();
    assert.deepEqual(radio.status().rooms.map(r => [r.id, r.online]), [['buero', true]]);
    await radio.play(['buero'], 'Radio 88.6');
    assert.equal(w.url, 'http://radio886.at/streams/radio_88.6/mp3');
    const noUrl = new Radio({ stations: [{ name: 'Nur Favorit', favorite: 'X' }], wiim: [{ name: 'Büro', host: w.host }], log: quiet, pollInterval: 100000, discoverFn: async () => [] });
    t.after(() => noUrl.close());
    await noUrl.start();
    await assert.rejects(noUrl.play(['buero'], 'nur_favorit'), /Stream-Adresse/);
});
