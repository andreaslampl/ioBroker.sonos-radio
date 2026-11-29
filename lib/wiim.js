'use strict';

/*
 * WiiM (and other LinkPlay based) streamers via their local HTTP API ("HTTP API for WiiM Products"):
 *   https://<ip>/httpapi.asp?command=<cmd>   (WiiM: HTTPS with an own certificate; older LinkPlay devices: http)
 *   getStatusEx                -> JSON with DeviceName, uuid
 *   getPlayerStatus            -> JSON {status: play|stop|pause|load|none, vol, Title / Artist (hex coded UTF-8), mode}
 *   setPlayerCmd:play:<url>    play a stream URL
 *   setPlayerCmd:stop, setPlayerCmd:vol:<0-100>, setPlayerCmd:next / prev / pause / resume
 *   getPresetInfo              -> {preset_num, preset_list: [{number, name, url, source, picurl}]} (presets of the WiiM app:
 *                                 playlists, radio stations, Spotify / Tidal lists …)
 *   MCUKeyShortClick:<n>       play preset n
 * Same small interface as SonosPlayer (transportState, nowPlaying, getVolume, setVolume, stop) so Radio can treat it as a
 * room. Grouping with Sonos is not possible (different systems); each WiiM plays on its own.
 */

const http = require('node:http');
const https = require('node:https');
const { radioUri } = require('./sonos');

/** LinkPlay sends texts hex coded ("4f33" = "O3"); plain text is returned as it is */
function unhex(s) {
    const t = String(s || '');
    if (t.length >= 2 && t.length % 2 === 0 && /^[0-9a-f]+$/i.test(t)) {
        try {
            return Buffer.from(t, 'hex').toString('utf8');
        } catch {
            return t;
        }
    }
    return t;
}

class WiimPlayer {
    constructor(host, { timeout = 5000 } = {}) {
        this.host = String(host).trim();
        this.timeout = timeout;
        this.scheme = /^https?:\/\//.test(this.host) ? '' : null; // null = not known yet (try https, then http)
        this.lastUri = '';
        this.cache = null;
    }

    _get(url) {
        return new Promise((resolve, reject) => {
            const lib = url.startsWith('https:') ? https : http;
            const req = lib.get(url, { timeout: this.timeout, rejectUnauthorized: false }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`HTTP ${res.statusCode}`))));
            });
            req.on('timeout', () => req.destroy(new Error('keine Antwort')));
            req.on('error', reject);
        });
    }

    /** one command; finds out http/https on the first call */
    async cmd(command) {
        const path = `/httpapi.asp?command=${command}`;
        if (this.scheme === '') {
            return this._get(`${this.host.replace(/\/+$/, '')}${path}`);
        }
        if (this.scheme) {
            return this._get(`${this.scheme}://${this.host}${path}`);
        }
        try {
            const r = await this._get(`https://${this.host}${path}`);
            this.scheme = 'https';
            return r;
        } catch (err) {
            const r = await this._get(`http://${this.host}${path}`).catch(() => {
                throw err;
            });
            this.scheme = 'http';
            return r;
        }
    }

    async _json(command) {
        const text = await this.cmd(command);
        try {
            return JSON.parse(text);
        } catch {
            throw new Error(`WiiM ${this.host}: unerwartete Antwort auf ${command}`);
        }
    }

    async deviceInfo() {
        const j = await this._json('getStatusEx');
        return { name: j.DeviceName || j.ssid || this.host, uuid: j.uuid || j.MAC || this.host };
    }

    /** player status, cached for 1 s (refresh asks state, title and volume one after another) */
    async status() {
        if (this.cache && Date.now() - this.cache.at < 1000) {
            return this.cache.st;
        }
        const st = await this._json('getPlayerStatus');
        this.cache = { at: Date.now(), st };
        return st;
    }

    async transportState() {
        const s = String((await this.status()).status || '').toLowerCase();
        return s === 'play' ? 'PLAYING' : s === 'load' ? 'TRANSITIONING' : s === 'pause' ? 'PAUSED_PLAYBACK' : 'STOPPED';
    }

    /** {uri, station, title}: uri = what we started last (the API does not report it) */
    async nowPlaying() {
        const st = await this.status();
        const title = unhex(st.Title);
        const artist = unhex(st.Artist);
        const clean = x => (x && !/^unknown?$/i.test(x) ? x : '');
        const t = [clean(artist), clean(title)].filter(Boolean).join(' - ');
        const playing = ['play', 'load'].includes(String(st.status || '').toLowerCase());
        return { uri: playing && this.lastUri ? radioUri(this.lastUri) : '', station: clean(unhex(st.Album)) || '', title: t };
    }

    async getVolume() {
        return Math.round(Number((await this.status()).vol) || 0);
    }

    async setVolume(v) {
        const n = Math.round(Math.min(100, Math.max(0, Number(v) || 0)));
        await this.cmd(`setPlayerCmd:vol:${n}`);
        this.cache = null;
    }

    /** play a stream URL (the device fetches it itself) */
    async playUrl(url) {
        // the URL is the rest of the command; only characters that would break the query are escaped
        await this.cmd(`setPlayerCmd:play:${encodeURI(String(url)).replace(/&/g, '%26').replace(/#/g, '%23')}`);
        this.lastUri = String(url);
        this.cache = null;
    }

    /** presets of the WiiM app [{n, name, source}] (empty when the device has none / does not know the command) */
    async presets() {
        let j;
        try {
            j = await this._json('getPresetInfo');
        } catch {
            return [];
        }
        const list = Array.isArray(j && j.preset_list) ? j.preset_list : [];
        return list
            .map(p => ({ n: Math.round(Number(p.number)), name: unhex(p.name || '').trim(), source: String(p.source || '') }))
            .filter(p => p.n >= 1 && p.n <= 20 && p.name)
            .sort((a, b) => a.n - b.n);
    }

    async playPreset(n) {
        await this.cmd(`MCUKeyShortClick:${Math.round(Number(n))}`);
        this.lastUri = '';
        this.cache = null;
    }

    /** next / prev / pause / resume */
    async control(action) {
        if (!['next', 'prev', 'pause', 'resume'].includes(action)) {
            throw new Error(`Unbekannter Befehl "${action}"`);
        }
        await this.cmd(`setPlayerCmd:${action}`);
        this.cache = null;
    }

    async stop() {
        await this.cmd('setPlayerCmd:stop');
        this.cache = null;
    }
}

module.exports = { WiimPlayer, unhex };
