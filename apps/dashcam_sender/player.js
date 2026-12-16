'use strict';
/**
 * player.js - Native BMW iDrive 7 Drive Recorder video player controller.
 *
 * Drives BMW's built-in hardware H.264 playback pipeline over SOME/IP:
 *   - org.genivi.am.commandinterface.CommandControl (instance "1")
 *       connect({ sourceID: 1041, sinkID: 1024 }) / disconnect({ mainConnectionID })
 *   - de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer
 *       (instance "VideoWidgetFrontInterruptExclusive")
 *       playFile({ path, languageCode: 7695972 }), sendButtonEvent, setTime
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var EventEmitter = require('events');

var IFACE_MP = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
var INST_MP = 'VideoWidgetFrontInterruptExclusive';
var IFACE_AM = 'org.genivi.am.commandinterface.CommandControl';
var INST_AM = '1';

var AUDIO_SOURCE_ID = 1041;
var AUDIO_SINK_ID = 1024;
var DEFAULT_LANG_CODE = 7695972;

var STATE_BY_NUM = {
    0: 'PLAYER_STATE_UNKNOWN',
    1: 'PLAYER_STATE_PLAY',
    2: 'PLAYER_STATE_STOP',
    3: 'PLAYER_STATE_PAUSE',
    4: 'PLAYER_STATE_FAST_FORWARD',
    5: 'PLAYER_STATE_FAST_BACKWARD'
};

function normalizePlayerState(raw) {
    if (typeof raw === 'number') return STATE_BY_NUM[raw] || 'PLAYER_STATE_UNKNOWN';
    if (raw && typeof raw === 'object' && raw.playerState !== undefined) {
        return normalizePlayerState(raw.playerState);
    }
    return raw ? String(raw) : 'PLAYER_STATE_UNKNOWN';
}

function waitMs(ms) {
    return new Promise(function (resolve) {
        var t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
    });
}

class NativeVideoPlayer extends EventEmitter {
    constructor(opts) {
        super();
        opts = opts || {};
        this.signals = opts.signals || null;
        this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };

        this._inited = false;
        this._initPromise = null;
        this._mpSub = null;
        this._amSub = null;
        this._mpProxy = null;
        this._amProxy = null;

        this.playerState = 'PLAYER_STATE_STOP';
        this.mainConnectionID = -1;
        this.audioConnected = false;
        this.currentFile = '';
        this.elapsedMs = 0;
        this.totalMs = 0;
        this.fallbackDurationSec = 0;
        this.available = false;
        this.lastError = '';
        this._stopped = false;
    }

    init() {
        if (this._inited) return Promise.resolve(this.available);
        if (this._initPromise) return this._initPromise;
        var self = this;

        if (!this.signals || typeof this.signals.watch !== 'function') {
            this._inited = true;
            this.available = false;
            return Promise.resolve(false);
        }

        this._initPromise = Promise.resolve().then(function () {
            return self.signals.watch(IFACE_MP, INST_MP, {
                playerState: function (v) { self._onPlayerState(v); },
                currentItemTime: function (v) { self._onItemTime(v); }
            }, self.log);
        }).then(function (mpSub) {
            self._mpSub = mpSub;
            self._mpProxy = mpSub && mpSub.proxy ? mpSub.proxy : null;
            if (self._mpProxy && typeof self.signals.on === 'function') {
                return self.signals.on(self._mpProxy, 'playbackErrorEvent', function (ev) {
                    var name = ev && ev.event !== undefined ? String(ev.event) : String(ev || '');
                    if (name && name !== 'NO_ERROR' && name !== '0') {
                        self.lastError = 'Video could not be played.';
                        self.log.warn('player playbackErrorEvent: ' + name);
                        self.emit('error', self.lastError);
                    }
                }, self.log).catch(function () {});
            }
        }).then(function () {
            return self.signals.watch(IFACE_AM, INST_AM, {
                listOfMainConnections: function () {}
            }, self.log);
        }).then(function (amSub) {
            self._amSub = amSub;
            self._amProxy = amSub && amSub.proxy ? amSub.proxy : null;
            if (self._amProxy && typeof self.signals.on === 'function') {
                return self.signals.on(self._amProxy, 'sinkNotification', function (ev) {
                    self._onSinkNotification(ev);
                }, self.log).catch(function () {});
            }
        }).then(function () {
            self._inited = true;
            self.available = !!self._mpProxy;
            return self.available;
        }).catch(function (err) {
            self._inited = true;
            self.available = !!self._mpProxy;
            self.log.warn('player init warning: ' + (err && err.message || err));
            return self.available;
        });

        return this._initPromise;
    }

    _onPlayerState(raw) {
        var next = normalizePlayerState(raw);
        if (next === this.playerState) return;
        this.playerState = next;
        this.emit('state', next);
    }

    _onItemTime(v) {
        if (!v || typeof v !== 'object') return;
        var elapsed = Number(v.elapsed) || 0;
        var total = Number(v.total) || 0;
        this.elapsedMs = elapsed;
        if (total > 0) this.totalMs = total;
        var effTotalMs = this.totalMs > 0 ? this.totalMs : (this.fallbackDurationSec * 1000);
        var frac = effTotalMs > 0 ? Math.max(0, Math.min(1, elapsed / effTotalMs)) : 0;
        this.emit('progress', {
            elapsedSec: Math.round(elapsed / 1000),
            totalSec: Math.round(effTotalMs / 1000),
            fraction: frac
        });
    }

    _onSinkNotification(ev) {
        if (!ev || !this._amProxy) return;
        if (ev.sinkID !== AUDIO_SINK_ID) return;
        var notif = ev.notification;
        if (notif && notif.type === 67 && (notif.value === 1 || notif.value === 2)) {
            this.signals.call(this._amProxy, 'setMainSinkSoundProperty', {
                sinkID: AUDIO_SINK_ID,
                soundProperty: { type: 26, value: 1 }
            }, 3000).catch(function () {});
        }
    }

    _connectAudio() {
        var self = this;
        if (!this._amProxy) return Promise.resolve(true);
        if (this.audioConnected) return Promise.resolve(true);
        return this.signals.call(this._amProxy, 'connect', {
            sourceID: AUDIO_SOURCE_ID,
            sinkID: AUDIO_SINK_ID
        }, 5000).then(function (res) {
            var err = res && res.amError;
            if (err === 'E_OK' || err === 'E_ALREADY_EXISTS' || err === 0 || err === 5) {
                if (res && typeof res.mainConnectionID === 'number') {
                    self.mainConnectionID = res.mainConnectionID;
                }
                self.audioConnected = true;
                return true;
            }
            self.log.warn('CommandControl.connect returned: ' + JSON.stringify(res));
            return false;
        }).catch(function (err) {
            self.log.warn('CommandControl.connect failed: ' + (err && err.message || err));
            return false;
        });
    }

    _disconnectAudio() {
        var self = this;
        if (!this._amProxy || !this.audioConnected) {
            this.audioConnected = false;
            return Promise.resolve();
        }
        var connId = this.mainConnectionID;
        this.audioConnected = false;
        this.mainConnectionID = -1;
        if (connId < 0) return Promise.resolve();
        return this.signals.call(this._amProxy, 'disconnect', {
            mainConnectionID: connId
        }, 3000).catch(function (err) {
            self.log.warn('CommandControl.disconnect failed: ' + (err && err.message || err));
        });
    }

    pressButton(buttonName) {
        var self = this;
        if (!this._mpProxy) return Promise.resolve();

        var chain = Promise.resolve();
        // BMW MediaPlayer quirk (verified in oap_drive_recorder): PAUSE -> STOP requires PLAY first.
        if (buttonName === 'STOP' && this.playerState === 'PLAYER_STATE_PAUSE') {
            chain = chain.then(function () { return self.pressButton('PLAY'); });
        }

        return chain.then(function () {
            return self.signals.call(self._mpProxy, 'sendButtonEvent', {
                button: buttonName,
                action: 'PRESS'
            }, 4000);
        }).then(function () {
            return self.signals.call(self._mpProxy, 'sendButtonEvent', {
                button: buttonName,
                action: 'RELEASE'
            }, 4000);
        }).catch(function (err) {
            self.log.warn('MediaPlayer.sendButtonEvent(' + buttonName + '): ' + (err && err.message || err));
        });
    }

    play(filePath, fallbackDurationSec) {
        var self = this;
        this.currentFile = filePath || '';
        this.fallbackDurationSec = Number(fallbackDurationSec) || 0;
        this.elapsedMs = 0;
        this.totalMs = this.fallbackDurationSec * 1000;
        this.lastError = '';

        this.emit('progress', {
            elapsedSec: 0,
            totalSec: Math.round(this.fallbackDurationSec),
            fraction: 0
        });

        return this.init().then(function (ok) {
            if (!ok || !self._mpProxy) {
                self.lastError = 'Video playback is unavailable on this display.';
                self.emit('error', self.lastError);
                return false;
            }
            var prep = Promise.resolve();
            if (self.playerState !== 'PLAYER_STATE_STOP' && self.playerState !== 'PLAYER_STATE_UNKNOWN') {
                prep = self.pressButton('STOP').then(function () { return waitMs(150); });
            }
            return prep.then(function () {
                return self._connectAudio();
            }).then(function () {
                return self.signals.call(self._mpProxy, 'playFile', {
                    path: filePath,
                    languageCode: DEFAULT_LANG_CODE
                }, 6000);
            }).then(function (res) {
                var entErr = res && res.EntError;
                if (entErr !== undefined && entErr !== 'OK' && entErr !== 0) {
                    self.log.warn('MediaPlayer.playFile returned: ' + JSON.stringify(res));
                }
                return self.setTime(1);
            }).then(function () {
                return true;
            });
        }).catch(function (err) {
            self.lastError = 'Could not start video playback.';
            self.log.warn('player.play failed: ' + (err && err.message || err));
            self.emit('error', self.lastError);
            return false;
        });
    }

    togglePlayPause() {
        if (this.playerState === 'PLAYER_STATE_PLAY') {
            return this.pressButton('PAUSE');
        }
        if (this.playerState === 'PLAYER_STATE_PAUSE') {
            return this.pressButton('PLAY');
        }
        if (this.currentFile) {
            return this.play(this.currentFile, this.fallbackDurationSec);
        }
        return Promise.resolve();
    }

    setTime(ms) {
        if (!this._mpProxy) return Promise.resolve();
        var clamped = Math.max(1, Math.round(Number(ms) || 1));
        return this.signals.call(this._mpProxy, 'setTime', {
            newTimeElapsed: clamped
        }, 4000).catch(function () {});
    }

    seekFraction(frac) {
        var f = Math.max(0, Math.min(1, Number(frac) || 0));
        var effTotalMs = this.totalMs > 0 ? this.totalMs : (this.fallbackDurationSec * 1000);
        if (effTotalMs <= 0) return Promise.resolve();
        var targetMs = Math.max(1, Math.round(f * effTotalMs));
        return this.setTime(targetMs);
    }

    stop() {
        var self = this;
        var p = Promise.resolve();
        if (this._mpProxy && this.playerState !== 'PLAYER_STATE_STOP' && this.playerState !== 'PLAYER_STATE_UNKNOWN') {
            p = this.pressButton('STOP');
        }
        return p.then(function () {
            self.playerState = 'PLAYER_STATE_STOP';
            return self._disconnectAudio();
        });
    }

    shutdown() {
        var self = this;
        if (this._stopped) return Promise.resolve();
        this._stopped = true;
        return this.stop().then(function () {
            var ps = [];
            if (self._mpSub && typeof self._mpSub.shutdown === 'function') ps.push(self._mpSub.shutdown());
            if (self._amSub && typeof self._amSub.shutdown === 'function') ps.push(self._amSub.shutdown());
            return Promise.all(ps);
        }).catch(function () {});
    }
}

module.exports = {
    NativeVideoPlayer: NativeVideoPlayer,
    IFACE_MP: IFACE_MP,
    INST_MP: INST_MP,
    IFACE_AM: IFACE_AM,
    INST_AM: INST_AM,
    AUDIO_SOURCE_ID: AUDIO_SOURCE_ID,
    AUDIO_SINK_ID: AUDIO_SINK_ID
};
