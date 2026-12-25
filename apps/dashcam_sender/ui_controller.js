'use strict';
/**
 * ui_controller.js - Native BMW iDrive 7 RHMI controller for Dashcam Sender.
 *
 * Screens:
 *   - MAIN (LT_State_Regular_ContentHidden + REC_PREVIEW): Drive Recorder clips list with
 *     "N / 10 recordings" counter, live right-hand JPEG thumbnail preview, refresh & settings.
 *   - CLIP_DETAIL (LT_State_Regular_ContentHidden + DET_PREVIEW): Play, Send to Phone,
 *     optional Camera View switcher, and Delete Recording.
 *   - PLAYBACK (LT_State_DriveRecorder_Playback + PLAYBACK_TOOLBAR): Full-screen native BMW
 *     hardware video playback with Play/Pause, Previous, Next, Send, Delete, and scrub bar.
 *   - SEND_SCREEN (LT_State_Wide): Optional MP4 conversion toggle, nearby device discovery
 *     via optional mgu-localsend service, live conversion/upload progress, and cancel.
 *   - SETTINGS / ABOUT / DELETE_POPUP / DELETE_ALL_POPUP / SEND_DONE_POPUP / STATUS_POPUP.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var recordings = require('./recordings');
var tsRemux = require('./ts_remux');
var i18n = require('./i18n');

var PAGE_SIZE = 10;
var PEER_SLOTS = 5;
var MIN_LOCALSEND_VERSION = '0.2.5';
var MP4_TMP_HEADROOM_BYTES = 32 * 1024 * 1024; // Keep at least 32 MB free in /tmp RAM

var STATIC_REFRESH_COMPONENTS = [
    { name: 'MAIN_TITLE', row: 0, cell: 'Text' },
    { name: 'BTN_PREV_PAGE', row: 0, cell: 'Text' },
    { name: 'BTN_NEXT_PAGE', row: 0, cell: 'Text' },
    { name: 'BTN_REFRESH', row: 0, cell: 'Text' },
    { name: 'SELECT_CLIPS_TITLE', row: 0, cell: 'Text' },
    { name: 'BTN_SEL_PREV_PAGE', row: 0, cell: 'Text' },
    { name: 'BTN_SEL_NEXT_PAGE', row: 0, cell: 'Text' },
    { name: 'CLIP_DETAIL_TITLE', row: 0, cell: 'Text' },
    { name: 'PLAYBACK_SPEEDLOCK', row: 0, cell: 'Text' },
    { name: 'TB_PREV', row: null, cell: 'ToolbarText' },
    { name: 'TB_NEXT', row: null, cell: 'ToolbarText' },
    { name: 'TB_SEND', row: null, cell: 'ToolbarText' },
    { name: 'TB_DELETE', row: null, cell: 'ToolbarText' },
    { name: 'SEND_SCREEN_TITLE', row: 0, cell: 'Text' },
    { name: 'BTN_SND_CANCEL', row: 0, cell: 'Text' },
    { name: 'SND_DEV_HDR', row: 0, cell: 'Text' },
    { name: 'BTN_SND_REFRESH', row: 0, cell: 'Text' },
    { name: 'SETTINGS_TITLE', row: 0, cell: 'Text' },
    { name: 'SET_HDR', row: 0, cell: 'Text' },
    { name: 'ABOUT_TITLE', row: 0, cell: 'Text' },
    { name: 'BTN_DEL_CONFIRM', row: 0, cell: 'Text' },
    { name: 'BTN_DEL_CANCEL', row: 0, cell: 'Text' },
    { name: 'BTN_DELALL_CONFIRM', row: 0, cell: 'Text' },
    { name: 'BTN_DELALL_CANCEL', row: 0, cell: 'Text' },
    { name: 'BTN_DONE_KEEP', row: 0, cell: 'Text' },
    { name: 'BTN_EXP_THIS', row: 0, cell: 'Text' },
    { name: 'BTN_EXP_SELECT', row: 0, cell: 'Text' },
    { name: 'BTN_EXP_CANCEL', row: 0, cell: 'Text' },
    { name: 'BTN_DELBAT_CONFIRM', row: 0, cell: 'Text' },
    { name: 'BTN_DELBAT_CANCEL', row: 0, cell: 'Text' },
    { name: 'BTN_ST_POP_OK', row: 0, cell: 'Text' }
];

function getFreeBytesDefault(dir) {
    try {
        var out = childProcess.execFileSync('df', ['-Pk', dir], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore']
        });
        var lines = String(out || '').trim().split('\n');
        if (lines.length < 2) return -1;
        var cols = lines[lines.length - 1].trim().split(/\s+/);
        if (cols.length < 4) return -1;
        var availKb = parseInt(cols[3], 10);
        return isFinite(availKb) && availKb >= 0 ? availKb * 1024 : -1;
    } catch (e) {
        return -1;
    }
}

function formatErrDetail(err) {
    if (!err) return 'unknown';
    var parts = [];
    if (err.code) parts.push('code=' + err.code);
    if (err.status) parts.push('status=' + err.status);
    if (err.message) parts.push(String(err.message));
    else parts.push(String(err));
    return parts.join(' ');
}

function mkdirpSync(dir) {
    var target = path.resolve(dir);
    var missing = [];
    var cur = target;
    while (!fs.existsSync(cur)) {
        missing.push(cur);
        var parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    for (var i = missing.length - 1; i >= 0; i--) {
        try {
            fs.mkdirSync(missing[i], 488); // 0o750
        } catch (err) {
            if (!err || err.code !== 'EEXIST') throw err;
        }
    }
}

var GID_STREAM_VIDEO = 'gid://GID_DYNAMIC_ENT_USB_VIDEOPICTURE';
var GID_ICON_PLAY = 'gid://GID_RHMI_VIDEORECORDER_PLAYBACK_CB_PLAY';
var GID_ICON_PAUSE = 'gid://GID_RHMI_VIDEORECORDER_PLAYBACK_CB_PAUSE';
var GID_ICON_BACK = 'gid://GID_RHMI_VIDEORECORDER_PLAYBACK_CB_BACK';
var GID_ICON_NEXT = 'gid://GID_RHMI_VIDEORECORDER_PLAYBACK_CB_NEXT';

function localizeCameraLabel(label, lang) {
    var l = i18n.normalizeActiveLang(lang);
    if (label === 'All Cameras') return i18n.tr(l, 'cam.all', 'All Cameras');
    if (label === 'Front & Rear') return i18n.tr(l, 'cam.frontRear', 'Front & Rear');
    if (label === 'Front Camera') return i18n.tr(l, 'cam.front', 'Front Camera');
    if (label === 'Rear Camera') return i18n.tr(l, 'cam.rear', 'Rear Camera');
    if (label === 'Left Camera') return i18n.tr(l, 'cam.left', 'Left Camera');
    if (label === 'Right Camera') return i18n.tr(l, 'cam.right', 'Right Camera');
    return i18n.tr(l, 'cam.video', label || 'Video');
}

function localizeDeleteError(code, fallbackMsg, lang) {
    var l = i18n.normalizeActiveLang(lang);
    if (l === 'en') return fallbackMsg || 'Unable to delete recording.';
    if (code === 'EINVAL') return i18n.tr(l, 'delete.err.einval', 'No recording selected.');
    if (code === 'READONLY') return i18n.tr(l, 'delete.err.readonly', 'Kept archive recordings are read-only here.');
    if (code === 'EISDIR') return i18n.tr(l, 'delete.err.eisdir', 'This recording could not be removed safely.');
    if (code === 'EACCES') {
        return i18n.tr(l, 'delete.err.eacces', 'Permission denied. Restart iDrive after installing, or delete in BMW Drive Recorder.');
    }
    if (code === 'EPERM') {
        if (/Permission denied/i.test(String(fallbackMsg || ''))) {
            return i18n.tr(l, 'delete.err.eacces', 'Permission denied. Restart iDrive after installing, or delete in BMW Drive Recorder.');
        }
        return i18n.tr(l, 'delete.err.epermOutside', 'This item cannot be deleted.');
    }
    if (/locate/i.test(String(fallbackMsg || ''))) {
        return i18n.tr(l, 'delete.err.locate', 'Could not locate recording folder.');
    }
    return i18n.tr(l, 'delete.err.generic', 'Could not delete recording. Please try again.');
}

function localizePlaybackError(msg, lang) {
    var l = i18n.normalizeActiveLang(lang);
    var s = String(msg || '');
    if (/unavailable on this display/i.test(s)) {
        return i18n.tr(l, 'playback.errUnavailable', 'Video playback is unavailable on this display.');
    }
    if (/Could not start/i.test(s)) {
        return i18n.tr(l, 'playback.errStart', 'Could not start video playback.');
    }
    if (!s || /could not be played/i.test(s)) {
        return i18n.tr(l, 'playback.errFallback', 'Could not play this recording.');
    }
    return l === 'en' ? s : i18n.tr(l, 'playback.errFallback', 'Could not play this recording.');
}

function peerSubtitle(peer, lang) {
    var l = i18n.normalizeActiveLang(lang);
    var parts = [];
    if (peer.deviceModel) parts.push(peer.deviceModel);
    else if (peer.deviceType) {
        var t = String(peer.deviceType).toLowerCase();
        var fallbackType = t.charAt(0).toUpperCase() + t.slice(1);
        if (t === 'mobile' || t === 'tablet' || t === 'desktop' || t === 'web') {
            parts.push(i18n.tr(l, 'peer.type.' + t, fallbackType));
        } else {
            parts.push(fallbackType);
        }
    }
    if (peer.trusted) parts.push(i18n.tr(l, 'peer.trusted', 'Trusted'));
    return parts.length ? parts.join(' · ') : i18n.tr(l, 'peer.nearby', 'Nearby device');
}

function friendlySendError(err, lang) {
    var l = i18n.normalizeActiveLang(lang);
    if (err && err.status === 409) {
        return i18n.tr(l, 'send.err.busy', 'Another transfer is in progress. Wait for it to finish and try again.');
    }
    var raw = err && err.message ? String(err.message) : String(err || '');
    if (!raw) return i18n.tr(l, 'send.err.generic', 'Could not send video. Please try again.');
    if (/Cancelled/i.test(raw)) return i18n.tr(l, 'send.err.cancelled', 'Transfer cancelled.');
    if (/CarPlay|Wi-Fi|wifi/i.test(raw)) return i18n.tr(l, 'send.err.wifi', 'Connect your phone to CarPlay or car Wi-Fi first.');
    if (/Declined/i.test(raw)) return i18n.tr(l, 'send.err.declined', 'Transfer was declined on the receiving device.');
    if (/currently in progress|another transfer/i.test(raw)) {
        return i18n.tr(l, 'send.err.busy', 'Another transfer is in progress. Wait for it to finish and try again.');
    }
    if (/busy/i.test(raw)) return i18n.tr(l, 'send.err.peerBusy', 'The receiving device is busy with another transfer.');
    if (/PIN/i.test(raw)) return i18n.tr(l, 'send.err.pin', 'The receiving device requires a PIN.');
    if (/no longer available/i.test(raw)) return i18n.tr(l, 'send.err.unavailable', 'Device is no longer nearby. Refresh and try again.');
    if (/Not enough temporary space to convert/i.test(raw)) {
        var m = /convert all (\d+) videos/i.exec(raw);
        if (m) {
            return i18n.tr(
                l,
                'send.err.spaceMulti',
                'Not enough temporary space to convert all {0} videos to MP4 at once. Send fewer clips or switch Video Format to Original (.ts).',
                m[1]
            );
        }
        return i18n.tr(
            l,
            'send.err.spaceSingle',
            'Not enough temporary space on the car to convert this video to MP4. Try switching Video Format to Original (.ts).'
        );
    }
    if (/ENOSPC|EDQUOT|disk quota|no space/i.test(raw)) {
        return i18n.tr(l, 'send.err.space', 'Not enough temporary space on the car to prepare this video.');
    }
    if (/EACCES|permission denied/i.test(raw)) {
        return i18n.tr(l, 'send.err.access', 'Could not access this video file. Please try again.');
    }
    if (/Encrypted/i.test(raw)) {
        return i18n.tr(l, 'send.err.encrypted', 'This video cannot be converted to MP4. Switch Video Format to Original (.ts).');
    }
    if (/H\.264|Unsupported|No video|not a valid/i.test(raw)) {
        return i18n.tr(l, 'send.err.convert', 'Could not convert this video to MP4. Try switching Video Format to Original (.ts).');
    }
    if (/ENOENT|ECONNREFUSED|not running|timed out/i.test(raw)) {
        return i18n.tr(l, 'send.err.install', 'Install MGU LocalSend Service from MGU Store to send videos.');
    }
    if (/ECONNRESET|EPIPE|network|socket|unreachable/i.test(raw)) {
        return i18n.tr(l, 'send.err.network', 'Connection to the device was interrupted. Please try again.');
    }
    return i18n.tr(l, 'send.err.generic', 'Could not send video. Please try again.');
}

function DashcamUIController(opts) {
    this.ui = opts.ui;
    this.settings = opts.settings;
    this.player = opts.player;
    this.localsend = opts.localsend; // { LocalSendClient, isAvailable }
    this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
    this.version = opts.version || '0.1.0';
    this.scanOpts = opts.scanOpts || {};
    this.dataDir = opts.dataDir || '';
    this.tmpDir = opts.tmpDir || '/tmp';
    this.getFreeBytesFn = opts.getFreeBytesFn || getFreeBytesDefault;
    this.remuxFn = opts.remuxFn || tsRemux.remuxTsToMp4;
    this.copyFn = opts.copyFn || tsRemux.copyToTempAsync;

    this.scan = null;
    this.page = 0;
    this.selectedIndex = -1;
    this.selectedVideoIdx = 0;
    this.sentIds = Object.create(null);

    // Multi-select screen state
    this.selectedIds = Object.create(null);
    this.selectPage = 0;

    // Thumbnail ResourceHandle cache: filePath -> handle
    this._thumbHandles = Object.create(null);
    this._gidsRegistered = false;

    // Playback state
    this.playbackActive = false;
    this.playbackDragging = false;
    this.playbackWasPlayingBeforeDrag = false;
    this.playbackDragFrac = 0;

    // On-demand LocalSend client (connected ONLY while SEND_SCREEN is active!)
    this.lsClient = null;
    this.lsAvailable = null; // null | true | false
    this.lsVersion = '';
    this.lsState = null;
    this.sendOpen = false;
    this.sendMode = 'single'; // 'single' | 'multi' | 'all' | 'log'
    this.sendTargetClips = [];
    this.sendTargetFiles = [];
    this._logSendSpec = null; // { path, title, sizeBytes } when sendMode === 'log'
    this.sendPhase = 'idle'; // 'idle' | 'preparing' | 'sending' | 'error'
    this.sendPercent = 0;
    this.sendPeerAlias = '';
    this.sendMessage = '';
    this.sendCancelRequested = false;
    this._sendInFlight = false;
    this._activeStagingPaths = [];
    this._lastSentClips = [];
    this._lastSentPeerAlias = '';

    // Pending delete context ('detail' | 'playback' | 'done')
    this._deleteOrigin = 'detail';
    this._statusReturnScreen = '';

    // Language state: live HMIContext > HMIContext2 > CLI --currentLanguage > 'en'
    this._langSources = {
        hmicontext: null,
        hmicontext2: null,
        cli: opts.cliLanguage || null
    };
    this._baseSidStrings = opts.baseSidStrings || null;
    this._baseSidLoaded = !!opts.baseSidStrings;
    this._lastBundleLang = null;
    this._lastAppliedLang = null;
    this._inited = false;
    this._selectClipsRendered = false;
    this._aboutRendered = false;
    this._sendStatusSpec = null;
}

DashcamUIController.prototype.getLanguageSetting = function () {
    if (!this.settings || typeof this.settings.get !== 'function') return 'auto';
    return i18n.normalizeLanguageSetting(this.settings.get('language'));
};

DashcamUIController.prototype.getDetectedLanguage = function () {
    return i18n.chooseDetectedLanguage(this._langSources);
};

DashcamUIController.prototype.getActiveLang = function () {
    return i18n.resolveLanguage(this.getLanguageSetting(), this.getDetectedLanguage());
};

DashcamUIController.prototype._t = function (key, fallbackText) {
    var args = Array.prototype.slice.call(arguments, 2);
    return i18n.tr.apply(null, [this.getActiveLang(), key, fallbackText].concat(args));
};

DashcamUIController.prototype._rhmi = function (enText) {
    return i18n.trRhmi(this.getActiveLang(), enText);
};

DashcamUIController.prototype._clipTitle = function (rec) {
    if (!rec) return '';
    if (rec.parsedTime !== undefined || rec.fallbackMs !== undefined) {
        return recordings.formatDisplayDateTime(rec.parsedTime, rec.fallbackMs, this.getActiveLang());
    }
    return rec.displayTitle || '';
};

DashcamUIController.prototype._setSendStatus = function (key, fallbackText) {
    var args = Array.prototype.slice.call(arguments, 2);
    this._sendStatusSpec = { kind: 'key', key: key, fallback: fallbackText, args: args };
    this.sendMessage = i18n.tr.apply(null, [this.getActiveLang(), key, fallbackText].concat(args));
};

DashcamUIController.prototype._setSendError = function (err) {
    this._sendStatusSpec = { kind: 'err', err: err };
    this.sendMessage = friendlySendError(err, this.getActiveLang());
};

DashcamUIController.prototype._resolveSendMessage = function () {
    var spec = this._sendStatusSpec;
    if (!spec) return this.sendMessage || this._t('common.ready', 'Ready');
    if (spec.kind === 'key') {
        this.sendMessage = i18n.tr.apply(null, [this.getActiveLang(), spec.key, spec.fallback].concat(spec.args || []));
        return this.sendMessage;
    }
    if (spec.kind === 'err') {
        this.sendMessage = friendlySendError(spec.err, this.getActiveLang());
        return this.sendMessage;
    }
    return this.sendMessage || this._t('common.ready', 'Ready');
};

DashcamUIController.prototype._loadBaseSidStrings = function () {
    if (this._baseSidLoaded) return this._baseSidStrings;
    this._baseSidLoaded = true;
    this._baseSidStrings = i18n.loadBaseSidStrings(__dirname);
    return this._baseSidStrings;
};

DashcamUIController.prototype._findStringBundle = function () {
    var probeIds = ['SETTINGS', 'MAIN', 'SET_HDR', 'LIST_SUMMARY', 'BTN_REFRESH', 'CLIP_DETAIL', 'SEND_SCREEN'];
    for (var i = 0; i < probeIds.length; i++) {
        var c = this.ui && typeof this.ui.comp === 'function' ? this.ui.comp(probeIds[i]) : null;
        if (c && typeof c.getStringBundle === 'function') {
            try {
                var b = c.getStringBundle();
                if (b && typeof b.setStrings === 'function') return b;
            } catch (e) {}
        }
    }
    return null;
};

DashcamUIController.prototype._refreshStaticComponents = function () {
    if (!this.ui || typeof this.ui.comp !== 'function') return;
    for (var i = 0; i < STATIC_REFRESH_COMPONENTS.length; i++) {
        var spec = STATIC_REFRESH_COMPONENTS[i];
        var c = this.ui.comp(spec.name);
        if (!c || typeof c.setValue !== 'function') continue;
        var desc = c._uiDescription;
        if (!desc) continue;
        var entry = spec.row === null
            ? (desc.cells && desc.cells[spec.cell])
            : (desc.rows && desc.rows[spec.row] && desc.rows[spec.row][spec.cell]);
        if (!entry || entry.type !== 'StringId' || typeof entry.value !== 'string' || !entry.value) continue;
        try {
            if (spec.row === null) {
                Promise.resolve(c.setValue(spec.cell, entry.value, 'StringId')).catch(function () {});
            } else {
                Promise.resolve(c.setValue(spec.row, spec.cell, entry.value, 'StringId')).catch(function () {});
            }
        } catch (e) {}
    }
};

DashcamUIController.prototype._applyRhmiBundle = function (targetLang) {
    var self = this;
    if (this._lastBundleLang === targetLang) return Promise.resolve(false);
    this._lastBundleLang = targetLang;
    var baseSids = this._loadBaseSidStrings();
    var bundle = this._findStringBundle();
    if (!baseSids || !bundle) return Promise.resolve(false);

    var patch = {};
    var keys = Object.keys(baseSids);
    for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('SID_CN_DYNAMIC_') === 0) continue;
        var val = baseSids[k];
        if (!val) continue;
        patch[k] = targetLang !== 'en' ? i18n.trRhmi(targetLang, val) : val;
    }
    try {
        return Promise.resolve(bundle.setStrings(patch)).then(function () {
            self._refreshStaticComponents();
            return true;
        }, function () {
            return false;
        });
    } catch (e) {
        return Promise.resolve(false);
    }
};

DashcamUIController.prototype.applyLanguage = function (force) {
    var self = this;
    var targetLang = this.getActiveLang();
    var changed = this._lastAppliedLang !== targetLang;
    if (!changed && !force) return Promise.resolve();
    this._lastAppliedLang = targetLang;

    return this._applyRhmiBundle(targetLang).then(function () {
        if (self.scan) self.renderMain();
        self.renderSettings();
        if (self.getSelectedClip()) self.renderClipDetail();
        if (self._selectClipsRendered && self.scan) self.renderSelectClips();
        if (self.sendOpen) self.renderSendScreen();
        if (self.playbackActive) {
            var pbRec = self.getSelectedClip();
            if (pbRec) self.ui.text('PLAYBACK_TITLE', self._clipTitle(pbRec));
            self.renderPlaybackControls();
        }
        if (self._aboutRendered) self.renderAbout();
    });
};

DashcamUIController.prototype.setDetectedLanguage = function (sourceSlot, rawVal) {
    var slot = sourceSlot === 'hmicontext2' ? 'hmicontext2' : (sourceSlot === 'cli' ? 'cli' : 'hmicontext');
    var parsed = i18n.parseHmiLanguage(rawVal);
    if (!parsed) return;
    var srcLabel = slot === 'hmicontext2' ? 'HMIContext2' : (slot === 'cli' ? 'CLI' : 'HMIContext');
    var prevLang = this.getActiveLang();
    this._langSources[slot] = Object.assign({ source: srcLabel }, parsed);
    var nextLang = this.getActiveLang();
    this._debug('Language signal (' + srcLabel + '): ' + parsed.enumName + ' -> active=' + nextLang);
    if (this._inited && nextLang !== prevLang) {
        this.applyLanguage(false);
    }
};

DashcamUIController.prototype.onCycleLanguage = function () {
    var modes = i18n.LANGUAGE_MODES;
    var cur = this.getLanguageSetting();
    var idx = modes.indexOf(cur);
    var next = modes[(idx + 1) % modes.length];
    if (this.settings && typeof this.settings.set === 'function') {
        this.settings.set('language', next, 'user');
    }
    this.log.info('Language setting changed: ' + cur + ' -> ' + next + ' (active=' + this.getActiveLang() + ')');
    return this.applyLanguage(true);
};

DashcamUIController.prototype.getRemuxEnabled = function () {
    if (!this.settings || typeof this.settings.get !== 'function') return false;
    return this.settings.get('remuxMp4') === true;
};

DashcamUIController.prototype.getIncludeKept = function () {
    if (!this.settings || typeof this.settings.get !== 'function') return false;
    return this.settings.get('includeKept') === true;
};

DashcamUIController.prototype.getDebugLogEnabled = function () {
    if (!this.settings || typeof this.settings.get !== 'function') return false;
    return this.settings.get('debugLog') === true;
};

DashcamUIController.prototype._debug = function (msg) {
    if (this.getDebugLogEnabled() && this.log && typeof this.log.info === 'function') {
        this.log.info('[DEBUG] ' + msg);
    }
};

DashcamUIController.prototype.getSelectedClip = function () {
    if (!this.scan || !this.scan.items) return null;
    if (this.selectedIndex < 0 || this.selectedIndex >= this.scan.items.length) return null;
    return this.scan.items[this.selectedIndex];
};

DashcamUIController.prototype.getSelectedVideo = function (rec) {
    if (!rec || !rec.videos || rec.videos.length === 0) return null;
    var idx = this.selectedVideoIdx;
    if (idx < 0 || idx >= rec.videos.length) idx = 0;
    return rec.videos[idx];
};

DashcamUIController.prototype.init = function () {
    var self = this;
    var ui = this.ui;

    this._registerNativeGids();

    // Main recordings list handlers
    for (var i = 0; i < PAGE_SIZE; i++) {
        (function (slotIdx) {
            ui.onClick('REC_' + slotIdx, function () { return self.onRecordingClick(slotIdx); });
            var c = ui.comp('REC_' + slotIdx);
            if (c && typeof c.on === 'function') {
                c.on('focus', function (ev) {
                    if (ev && (ev.focus === true || ev.value === true || (ev.focus !== false && ev.row !== undefined))) {
                        self.onRecordingFocus(slotIdx);
                    }
                });
            }
        })(i);
    }
    ui.onClick('BTN_PREV_PAGE', function () {
        if (self.page > 0) {
            self.page--;
            self.renderMain();
        }
    });
    ui.onClick('BTN_NEXT_PAGE', function () {
        var total = self.scan ? self.scan.items.length : 0;
        var maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
        if (self.page < maxPage) {
            self.page++;
            self.renderMain();
        }
    });
    ui.onClick('BTN_SEND_ALL', function () {
        return self.openSendForAll();
    });
    ui.onClick('BTN_SELECT_MULTI', function () {
        return self.openSelectClips();
    });
    ui.onClick('BTN_REFRESH', function () {
        self.refreshRecordings();
    });
    ui.onClick('BTN_SETTINGS', function () {
        self.renderSettings();
        return ui.open('SETTINGS');
    });

    // Multi-select screen handlers
    for (var s = 0; s < PAGE_SIZE; s++) {
        (function (slotIdx) {
            ui.onClick('SEL_' + slotIdx, function () { return self.onSelectToggle(slotIdx); });
            var sc = ui.comp('SEL_' + slotIdx);
            if (sc && typeof sc.on === 'function') {
                sc.on('focus', function (ev) {
                    if (ev && (ev.focus === true || ev.value === true || (ev.focus !== false && ev.row !== undefined))) {
                        self.onSelectFocus(slotIdx);
                    }
                });
            }
        })(s);
    }
    ui.onClick('BTN_SEL_PREV_PAGE', function () {
        if (self.selectPage > 0) {
            self.selectPage--;
            self.renderSelectClips();
        }
    });
    ui.onClick('BTN_SEL_NEXT_PAGE', function () {
        var total = self.scan ? self.scan.items.length : 0;
        var maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
        if (self.selectPage < maxPage) {
            self.selectPage++;
            self.renderSelectClips();
        }
    });
    ui.onClick('BTN_SEL_TOGGLE_ALL', function () { return self.onSelectToggleAll(); });
    ui.onClick('BTN_SEL_SEND', function () { return self.onSelectSend(); });
    ui.onClick('BTN_SEL_DELETE', function () { return self.promptDeleteSelected(); });

    // Clip Detail actions
    ui.onClick('BTN_DET_PLAY', function () { return self.openPlayback(); });
    ui.onClick('BTN_DET_SEND', function () { return self.promptSendFromClip(); });
    ui.onClick('BTN_DET_CAM', function () { return self.onCycleCamera(); });
    ui.onClick('BTN_DET_DELETE', function () { return self.promptDeleteCurrent('detail'); });

    // Playback Toolbar actions
    ui.onClick('TB_PLAY_PAUSE', function () { return self.onPlaybackToggle(); });
    ui.onClick('TB_PREV', function () { return self.onPlaybackStep(-1); });
    ui.onClick('TB_NEXT', function () { return self.onPlaybackStep(1); });
    ui.onClick('TB_SEND', function () { return self.onPlaybackSend(); });
    ui.onClick('TB_DELETE', function () { return self.onPlaybackDelete(); });

    // Interactive progress bar scrubbing (exact BMW Drive Recorder subType 7 = drag, 6 = confirm)
    var progComp = ui.comp('PLAYBACK_PROGRESS');
    if (progComp && typeof progComp.on === 'function') {
        progComp.on('action', function (ev) {
            self.onProgressBarAction(ev);
        });
    }

    // Forward playback screen focus to the native video widget (matches oap_drive_recorder)
    var pbState = ui.comp('PLAYBACK');
    if (pbState && typeof pbState.on === 'function') {
        pbState.on('focus', function (ev) {
            var vidComp = ui.comp('PLAYBACK_VIDEO');
            if (vidComp && typeof vidComp.setValue === 'function' && ev && ev.focus !== undefined) {
                Promise.resolve(vidComp.setValue(0, 'eParam_Focused', !!ev.focus, 'Bool')).catch(function () {});
            }
        });
    }

    // Send Screen actions
    ui.onClick('BTN_SND_FORMAT', function () { return self.onToggleRemux(); });
    ui.onClick('BTN_SND_CANCEL', function () { return self.onCancelSend(); });
    ui.onClick('BTN_SND_REFRESH', function () { return self.onRefreshPeers(); });
    for (var p = 0; p < PEER_SLOTS; p++) {
        (function (peerIdx) {
            ui.onClick('SND_PEER_' + peerIdx, function () { return self.onPeerClick(peerIdx); });
        })(p);
    }

    // Settings & About actions
    ui.onClick('SET_LANGUAGE', function () { return self.onCycleLanguage(); });
    ui.onClick('SET_REMUX', function () { return self.onToggleRemux(); });
    ui.onClick('SET_SOURCE', function () { return self.onToggleSource(); });
    ui.onClick('SET_DELETE_ALL', function () { return self.promptDeleteAll(); });
    ui.onClick('SET_DEBUG_LOG', function () { return self.onToggleDebugLog(); });
    ui.onClick('SET_SEND_LOG', function () { return self.onSendDiagnosticLog(); });
    ui.onClick('SET_ABOUT', function () {
        self.renderAbout();
        return ui.open('ABOUT');
    });

    // Modal popups
    ui.onClick('BTN_DEL_CONFIRM', function () { return self.confirmDeleteCurrent(); });
    ui.onClick('BTN_DEL_CANCEL', function () { return ui.close('DELETE_POPUP'); });

    ui.onClick('BTN_DELALL_CONFIRM', function () { return self.confirmDeleteAll(); });
    ui.onClick('BTN_DELALL_CANCEL', function () { return ui.close('DELETE_ALL_POPUP'); });

    ui.onClick('BTN_DELBAT_CONFIRM', function () { return self.confirmDeleteSelected(); });
    ui.onClick('BTN_DELBAT_CANCEL', function () { return ui.close('DELETE_BATCH_POPUP'); });

    ui.onClick('BTN_EXP_THIS', function () { return self.onExportScopeThis(); });
    ui.onClick('BTN_EXP_ALL', function () { return self.onExportScopeAll(); });
    ui.onClick('BTN_EXP_SELECT', function () { return self.onExportScopeSelect(); });
    ui.onClick('BTN_EXP_CANCEL', function () { return ui.close('EXPORT_SCOPE_POPUP'); });

    ui.onClick('BTN_DONE_KEEP', function () { return ui.close('SEND_DONE_POPUP'); });
    ui.onClick('BTN_DONE_DELETE', function () { return self.onDeleteAfterSend(); });

    ui.onClick('BTN_ST_POP_OK', function () { return ui.close('STATUS_POPUP'); });

    // State visibility hooks: stop hardware playback & close LocalSend lease when leaving screens!
    if (typeof ui.onVisible === 'function') {
        ui.onVisible(function (stateName, visible) {
            if (stateName === 'PLAYBACK' && !visible && self.playbackActive) {
                self.stopPlayback();
            }
            if (stateName === 'SEND_SCREEN' && !visible && self.sendOpen) {
                self.closeSendSession();
            }
            if (stateName === 'MAIN' && visible) {
                self.refreshRecordings();
            }
        });
    }

    // Player events
    if (this.player && typeof this.player.on === 'function') {
        this.player.on('state', function () {
            if (self.playbackActive) self.renderPlaybackControls();
        });
        this.player.on('progress', function (prog) {
            if (self.playbackActive && !self.playbackDragging) {
                self.renderPlaybackProgress(prog.elapsedSec, prog.totalSec, prog.fraction);
            }
        });
        this.player.on('error', function (msg) {
            if (self.playbackActive) {
                self.stopPlayback();
                self.showStatusPopup(
                    self._t('playback.errTitle', 'Playback Unavailable'),
                    localizePlaybackError(msg, self.getActiveLang())
                );
            }
        });
    }

    this._inited = true;
    this._lastAppliedLang = this.getActiveLang();
    this._applyRhmiBundle(this._lastAppliedLang);
    this._sweepStaleStagingFiles();
    this.log.info('dashcam_sender started v' + this.version + ' lang=' + this._lastAppliedLang +
        ' (' + this.getLanguageSetting() + ') tmpDir=' + this.tmpDir + ' remuxMp4=' + this.getRemuxEnabled() +
        ' debugLog=' + this.getDebugLogEnabled());
    this.refreshRecordings();
    if (this.scan) {
        this.log.info('Initial clip scan: stock=' + this.scan.stockCount + ' bytes=' + this.scan.stockBytes +
            (this.scan.keptAvailable ? (' kept=' + this.scan.keptCount) : ''));
    }
};

DashcamUIController.prototype._sweepStaleStagingFiles = function () {
    var uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    var prefix = 'dashcam_sender_' + uid + '_';
    var dirs = [this.tmpDir];
    if (this.tmpDir !== '/tmp') dirs.push('/tmp');
    var legacyDataTmp = this.dataDir ? path.join(this.dataDir, 'tmp') : '';
    if (legacyDataTmp && dirs.indexOf(legacyDataTmp) === -1) dirs.push(legacyDataTmp);

    for (var d = 0; d < dirs.length; d++) {
        var dir = dirs[d];
        if (!dir || !fs.existsSync(dir)) continue;
        try {
            var entries = fs.readdirSync(dir);
            for (var i = 0; i < entries.length; i++) {
                var name = entries[i];
                if (name.indexOf(prefix) === 0 || (dir !== '/tmp' && name.indexOf('dashcam_sender_') === 0)) {
                    try { fs.unlinkSync(path.join(dir, name)); } catch (e) {}
                }
            }
            if (legacyDataTmp && dir === legacyDataTmp) {
                try { fs.rmdirSync(legacyDataTmp); } catch (e) {}
            }
        } catch (e) {}
    }
};

DashcamUIController.prototype._registerNativeGids = function () {
    if (this._gidsRegistered) return;
    this._gidsRegistered = true;
    var self = this;
    var rhmi = this.ui && this.ui.rhmi;
    if (!rhmi || typeof rhmi.getResourceBundle !== 'function') return;
    var rb = rhmi.getResourceBundle();
    if (!rb || typeof rb.createResourceHandles !== 'function') return;
    Promise.resolve(rb.createResourceHandles([
        GID_STREAM_VIDEO,
        GID_ICON_PLAY,
        GID_ICON_PAUSE,
        GID_ICON_BACK,
        GID_ICON_NEXT
    ])).then(function () {
        var prevComp = self.ui.comp('TB_PREV');
        var nextComp = self.ui.comp('TB_NEXT');
        if (prevComp && typeof prevComp.setValue === 'function') {
            Promise.resolve(prevComp.setValue('ToolbarIcon', GID_ICON_BACK, 'ResourceId')).catch(function () {});
        }
        if (nextComp && typeof nextComp.setValue === 'function') {
            Promise.resolve(nextComp.setValue('ToolbarIcon', GID_ICON_NEXT, 'ResourceId')).catch(function () {});
        }
    }).catch(function () {});
};

DashcamUIController.prototype._setPreviewThumb = function (compName, thumbPath) {
    var ui = this.ui;
    var comp = ui.comp(compName);
    if (!comp || typeof comp.setValue !== 'function') return Promise.resolve();

    if (!thumbPath) {
        return Promise.resolve(comp.setValue(0, 'eParam_Visible', false, 'Bool')).catch(function () {});
    }

    var rhmi = ui.rhmi;
    if (!rhmi || typeof rhmi.getResourceBundle !== 'function') {
        return Promise.resolve();
    }
    var rb = rhmi.getResourceBundle();
    if (!rb) return Promise.resolve();

    var self = this;
    var uri = 'file://' + thumbPath;
    var cached = this._thumbHandles[thumbPath];

    var resolveHandle = cached
        ? Promise.resolve(cached)
        : Promise.resolve().then(function () {
            var existing = typeof rb.getResourceHandle === 'function' ? rb.getResourceHandle(uri) : null;
            if (existing) return existing;
            if (typeof rb.createResourceHandles !== 'function') return null;
            return Promise.resolve(rb.createResourceHandles([uri])).then(function (created) {
                var h = typeof rb.getResourceHandle === 'function' ? rb.getResourceHandle(uri) : null;
                if (!h && Array.isArray(created) && created.length > 0) h = created[0];
                return h || uri;
            });
        });

    return resolveHandle.then(function (handle) {
        if (!handle) {
            return comp.setValue(0, 'eParam_Visible', false, 'Bool');
        }
        self._thumbHandles[thumbPath] = handle;
        return Promise.resolve(comp.setValue(0, 'Illustration', handle, 'Asset')).then(function () {
            return comp.setValue(0, 'eParam_Visible', true, 'Bool');
        });
    }).catch(function () {
        return Promise.resolve(comp.setValue(0, 'eParam_Visible', false, 'Bool')).catch(function () {});
    });
};

DashcamUIController.prototype._setPlaybackVideoSurface = function (useLiveStream, thumbPath) {
    var comp = this.ui.comp('PLAYBACK_VIDEO');
    if (!comp || typeof comp.setValue !== 'function') return Promise.resolve();

    if (useLiveStream) {
        return Promise.resolve(comp.setValue(0, 'Illustration', GID_STREAM_VIDEO, 'ResourceId'))
            .then(function () { return comp.setValue(0, 'eParam_Visible', true, 'Bool'); })
            .catch(function () {});
    }
    return this._setPreviewThumb('PLAYBACK_VIDEO', thumbPath);
};

DashcamUIController.prototype._setPlaybackSpeedlockState = function (locked) {
    var rhmi = this.ui && this.ui.rhmi;
    var stateComp = this.ui.comp('PLAYBACK');
    var vidComp = this.ui.comp('PLAYBACK_VIDEO');
    var ps = [];

    if (rhmi && typeof rhmi.update === 'function' && stateComp && typeof stateComp.getId === 'function') {
        var sid = stateComp.getId();
        // Matches oap_drive_recorder PlaybackHmi.setHmiIdSpeedlock:
        // UpdateTypes.DataModelUpdate=0, ParameterMapKeys: Value=0, ValueType=1, Cell=3, Bool=5
        ps.push(Promise.resolve(rhmi.update([
            {
                type: 0,
                data: {
                    componentId: sid,
                    parameterMaps: [{ 0: !locked, 1: 5, 3: 'DriveRecorderVisible' }]
                }
            },
            {
                type: 0,
                data: {
                    componentId: sid,
                    parameterMaps: [{ 0: !!locked, 1: 5, 3: 'VideoVisible' }]
                }
            }
        ])).catch(function () {}));
    }
    if (vidComp && typeof vidComp.setValue === 'function') {
        ps.push(Promise.resolve(vidComp.setValue(0, 'eParam_Visible', !locked, 'Bool')).catch(function () {}));
    }
    return Promise.all(ps);
};

/* ---------------- Scanning & Main Screen ---------------- */

DashcamUIController.prototype.refreshRecordings = function () {
    var opts = Object.assign({}, this.scanOpts, {
        includeKept: this.getIncludeKept()
    });
    this.scan = recordings.scanRecordings(opts);
    var total = this.scan.items.length;
    var maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
    if (this.page > maxPage) this.page = maxPage;
    if (this.selectedIndex >= total) this.selectedIndex = total - 1;
    this.renderMain();
};

DashcamUIController.prototype.formatCounterSummary = function () {
    var sc = this.scan;
    if (!sc) return this._t('common.driveRecorder', 'Drive Recorder');
    var base = this._t('main.counter', '{0} / {1} recordings · {2}', sc.stockCount, sc.stockMax, recordings.formatBytes(sc.stockBytes));
    if (sc.keptAvailable && this.getIncludeKept()) {
        base += this._t('main.counterArchive', ' (+{0} archive)', sc.keptCount);
    }
    return base;
};

DashcamUIController.prototype.renderMain = function () {
    var ui = this.ui;
    var sc = this.scan || { items: [], stockCount: 0, stockMax: 10, stockBytes: 0 };
    var items = sc.items;

    ui.text('LIST_SUMMARY', this.formatCounterSummary());

    if (items.length === 0) {
        ui.text('LIST_EMPTY', sc.stockExists
            ? this._t('main.emptySaved', 'No Drive Recorder videos saved yet.')
            : this._t('main.emptyNoStorage', 'Drive Recorder storage not found on this car.'));
        ui.visible('LIST_EMPTY', true);
        this._setPreviewThumb('REC_PREVIEW', '');
    } else {
        ui.visible('LIST_EMPTY', false);
    }

    var start = this.page * PAGE_SIZE;
    for (var i = 0; i < PAGE_SIZE; i++) {
        var idx = start + i;
        var slot = 'REC_' + i;
        if (idx < items.length) {
            var rec = items[idx];
            var subParts = [
                rec.kind === 'Crash'
                    ? this._t('kind.crash', 'Crash')
                    : this._t('kind.event', 'Event'),
                rec.durationSec
                    ? this._t('common.secondsShort', '{0}s', rec.durationSec)
                    : this._t('common.video', 'Video'),
                recordings.formatBytes(rec.totalBytes)
            ];
            if (rec.source === 'kept') subParts.push(this._t('common.archive', 'Archive'));
            if (this.sentIds[rec.id]) subParts.push(this._t('common.sent', 'Sent'));
            ui.cells(slot, 0, {
                Text1stRow: this._clipTitle(rec),
                Text2ndRow: subParts.join(' · ')
            });
            ui.visible(slot, true);
        } else {
            ui.visible(slot, false);
        }
    }

    var totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    ui.visible('BTN_PREV_PAGE', this.page > 0);
    ui.visible('BTN_NEXT_PAGE', this.page + 1 < totalPages);

    if (items.length > 0) {
        var allBytes = 0;
        for (var b = 0; b < items.length; b++) allBytes += items[b].totalBytes;
        ui.cells('BTN_SEND_ALL', 0, {
            Text1stRow: this._rhmi('Send All Recordings'),
            Text2ndRow: items.length === 1
                ? this._t('main.sendAllSubSingle', '{0} clip · {1}', items.length, recordings.formatBytes(allBytes))
                : this._t('main.sendAllSubMulti', '{0} clips · {1}', items.length, recordings.formatBytes(allBytes))
        });
        ui.visible('BTN_SEND_ALL', true);
    } else {
        ui.visible('BTN_SEND_ALL', false);
    }

    if (items.length >= 2) {
        ui.cells('BTN_SELECT_MULTI', 0, {
            Text1stRow: this._rhmi('Select Recordings'),
            Text2ndRow: this._t('main.selectMultiSub', 'Pick multiple clips to send or delete')
        });
        ui.visible('BTN_SELECT_MULTI', true);
    } else {
        ui.visible('BTN_SELECT_MULTI', false);
    }

    // Show first clip's thumbnail on initial load if available
    if (items.length > 0 && start < items.length) {
        this._setPreviewThumb('REC_PREVIEW', items[start].thumbPath);
    }

    ui.cells('BTN_SETTINGS', 0, {
        Text1stRow: this._rhmi('Settings'),
        Text2ndRow: this.getRemuxEnabled()
            ? this._t('main.settingsSubOn', 'Convert to MP4: On')
            : this._t('main.settingsSubOff', 'Convert to MP4: Off')
    });
};

/* ---------------- Multi-Select Recordings Screen ---------------- */

DashcamUIController.prototype.getMultiSelectedClips = function () {
    var items = (this.scan && this.scan.items) || [];
    var out = [];
    for (var i = 0; i < items.length; i++) {
        if (this.selectedIds[items[i].id]) out.push(items[i]);
    }
    return out;
};

DashcamUIController.prototype.openSelectClips = function (preselectId) {
    this.selectedIds = Object.create(null);
    if (preselectId) {
        this.selectedIds[preselectId] = true;
    }
    this.selectPage = 0;
    this.renderSelectClips();
    return this.ui.open('SELECT_CLIPS');
};

DashcamUIController.prototype.renderSelectClips = function () {
    this._selectClipsRendered = true;
    var ui = this.ui;
    var items = (this.scan && this.scan.items) || [];
    var selClips = this.getMultiSelectedClips();
    var selBytes = 0;
    var deletableCount = 0;
    for (var s = 0; s < selClips.length; s++) {
        selBytes += selClips[s].totalBytes;
        if (selClips[s].canDelete) deletableCount++;
    }

    ui.text('SEL_SUMMARY', this._t('select.summary', '{0} of {1} selected', selClips.length, items.length) +
        (selClips.length > 0 ? ' · ' + recordings.formatBytes(selBytes) : ''));

    var totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (this.selectPage >= totalPages) this.selectPage = totalPages - 1;
    var start = this.selectPage * PAGE_SIZE;

    for (var i = 0; i < PAGE_SIZE; i++) {
        var idx = start + i;
        var slot = 'SEL_' + i;
        if (idx < items.length) {
            var rec = items[idx];
            var label = this._clipTitle(rec) + ' · ' + recordings.formatBytes(rec.totalBytes);
            if (this.sentIds[rec.id]) label += ' · ' + this._t('common.sent', 'Sent');
            ui.text(slot, label);
            if (typeof ui.checked === 'function') {
                ui.checked(slot, !!this.selectedIds[rec.id]);
            }
            ui.visible(slot, true);
        } else {
            ui.visible(slot, false);
        }
    }

    ui.visible('BTN_SEL_PREV_PAGE', this.selectPage > 0);
    ui.visible('BTN_SEL_NEXT_PAGE', this.selectPage + 1 < totalPages);

    var allSelected = items.length > 0 && selClips.length === items.length;
    ui.text('BTN_SEL_TOGGLE_ALL', allSelected
        ? this._t('select.clearAll', 'Clear Selection')
        : this._t('select.selectAll', 'Select All'));

    ui.cells('BTN_SEL_SEND', 0, {
        Text1stRow: this._rhmi('Send Selected'),
        Text2ndRow: selClips.length > 0
            ? (selClips.length === 1
                ? this._t('select.sendSubSingle', 'Send {0} recording ({1})', selClips.length, recordings.formatBytes(selBytes))
                : this._t('select.sendSubMulti', 'Send {0} recordings ({1})', selClips.length, recordings.formatBytes(selBytes)))
            : this._t('select.sendSubEmpty', 'Select one or more recordings above')
    });
    ui.enabled('BTN_SEL_SEND', selClips.length > 0);

    ui.cells('BTN_SEL_DELETE', 0, {
        Text1stRow: this._rhmi('Delete Selected'),
        Text2ndRow: deletableCount > 0
            ? (deletableCount === 1
                ? this._t('select.deleteSubSingle', 'Remove {0} recording from the car', deletableCount)
                : this._t('select.deleteSubMulti', 'Remove {0} recordings from the car', deletableCount))
            : this._t('select.deleteSubEmpty', 'Select recordings to delete')
    });
    ui.enabled('BTN_SEL_DELETE', deletableCount > 0);

    if (items.length > 0 && start < items.length) {
        this._setPreviewThumb('SEL_PREVIEW', items[start].thumbPath);
    } else {
        this._setPreviewThumb('SEL_PREVIEW', '');
    }
};

DashcamUIController.prototype.onSelectFocus = function (slotIdx) {
    if (!this.scan) return;
    var idx = this.selectPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.scan.items.length) return;
    this._setPreviewThumb('SEL_PREVIEW', this.scan.items[idx].thumbPath);
};

DashcamUIController.prototype.onSelectToggle = function (slotIdx) {
    if (!this.scan) return;
    var idx = this.selectPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.scan.items.length) return;
    var rec = this.scan.items[idx];
    if (this.selectedIds[rec.id]) {
        delete this.selectedIds[rec.id];
    } else {
        this.selectedIds[rec.id] = true;
    }
    this.renderSelectClips();
};

DashcamUIController.prototype.onSelectToggleAll = function () {
    var items = (this.scan && this.scan.items) || [];
    var selClips = this.getMultiSelectedClips();
    if (selClips.length === items.length) {
        this.selectedIds = Object.create(null);
    } else {
        for (var i = 0; i < items.length; i++) {
            this.selectedIds[items[i].id] = true;
        }
    }
    this.renderSelectClips();
};

DashcamUIController.prototype.onSelectSend = function () {
    var selClips = this.getMultiSelectedClips();
    if (selClips.length === 0) return Promise.resolve();
    var allItems = (this.scan && this.scan.items) || [];
    var mode = selClips.length === allItems.length && allItems.length > 1 ? 'all' : (selClips.length > 1 ? 'multi' : 'single');
    return this.openSendWithTargets(mode, selClips, mode === 'single' ? 0 : null);
};

DashcamUIController.prototype.promptDeleteSelected = function () {
    var selClips = this.getMultiSelectedClips();
    var deletable = [];
    var totalBytes = 0;
    for (var i = 0; i < selClips.length; i++) {
        if (selClips[i].canDelete) {
            deletable.push(selClips[i]);
            totalBytes += selClips[i].totalBytes;
        }
    }
    if (deletable.length === 0) return Promise.resolve();
    this.ui.text('DELBAT_POP_TITLE', deletable.length === 1
        ? this._rhmi('Delete Recording?')
        : this._rhmi('Delete Selected Recordings?'));
    this.ui.text('DELBAT_POP_BODY', deletable.length === 1
        ? this._t('select.delPopBodySingle', 'Delete {0} selected recording ({1})?', deletable.length, recordings.formatBytes(totalBytes))
        : this._t('select.delPopBodyMulti', 'Delete {0} selected recordings ({1})?', deletable.length, recordings.formatBytes(totalBytes)));
    return this.ui.open('DELETE_BATCH_POPUP');
};

DashcamUIController.prototype.confirmDeleteSelected = function () {
    var self = this;
    var selClips = this.getMultiSelectedClips();
    return this.ui.close('DELETE_BATCH_POPUP').then(function () {
        var res = recordings.deleteAllRecordings(selClips, self.scanOpts);
        self.selectedIds = Object.create(null);
        self.refreshRecordings();
        self.renderSelectClips();
        if (res.failed > 0) {
            return self.showStatusPopup(
                self._t('delete.incompleteTitle', 'Delete Incomplete'),
                self._t(
                    'delete.incompleteBody',
                    'Deleted {0}, failed {1}.\n{2}',
                    res.deleted,
                    res.failed,
                    localizeDeleteError(res.firstErrorCode, res.firstError, self.getActiveLang())
                )
            );
        }
        if (!self.scan || self.scan.items.length < 2) {
            return self.ui.open('MAIN');
        }
    });
};

DashcamUIController.prototype.onRecordingFocus = function (slotIdx) {
    if (!this.scan) return;
    var idx = this.page * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.scan.items.length) return;
    this._setPreviewThumb('REC_PREVIEW', this.scan.items[idx].thumbPath);
};

DashcamUIController.prototype.onRecordingClick = function (slotIdx) {
    if (!this.scan) return;
    var idx = this.page * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.scan.items.length) return;
    this.selectedIndex = idx;
    this.selectedVideoIdx = 0;
    this.renderClipDetail();
    return this.ui.open('CLIP_DETAIL');
};

/* ---------------- Clip Detail Screen ---------------- */

DashcamUIController.prototype.renderClipDetail = function () {
    var ui = this.ui;
    var rec = this.getSelectedClip();
    if (!rec) return;
    var vid = this.getSelectedVideo(rec);
    var lang = this.getActiveLang();

    ui.text('DET_HEADER', this._clipTitle(rec));

    var lines = [];
    var kindFull = rec.kind === 'Crash'
        ? this._t('kind.crashFull', 'Automatic Crash')
        : this._t('kind.eventFull', 'Manual Event');
    var line1 = kindFull + (vid && vid.durationSec ? ' · ' + this._t('common.secondsShort', '{0}s', vid.durationSec) : '');
    if (vid) line1 += ' · ' + recordings.formatBytes(vid.sizeBytes);
    lines.push(line1);

    var camText = vid ? localizeCameraLabel(vid.cameraLabel, lang) : this._t('common.video', 'Video');
    var line2 = camText;
    if (rec.maxKmh !== null && rec.maxKmh !== undefined) {
        line2 += ' · ' + this._t('detail.peakSpeed', 'Peak {0} km/h', rec.maxKmh);
    }
    if (this.sentIds[rec.id]) {
        line2 += ' · ' + this._t('common.sent', 'Sent');
    }
    lines.push(line2);
    ui.text('DET_META', lines.join('\n'));

    ui.cells('BTN_DET_PLAY', 0, {
        Text1stRow: this._rhmi('Play Video'),
        Text2ndRow: this._t('detail.playSub', 'Watch full screen on iDrive')
    });

    ui.cells('BTN_DET_SEND', 0, {
        Text1stRow: this._rhmi('Send to Phone'),
        Text2ndRow: this.getRemuxEnabled()
            ? this._t('detail.sendSubMp4', 'MP4 · Slower on iDrive, plays in iPhone Photos')
            : this._t('detail.sendSubTs', 'Original (.ts) · Fast transfer')
    });

    if (rec.videos.length > 1 && vid) {
        ui.cells('BTN_DET_CAM', 0, {
            Text1stRow: this._rhmi('Camera View'),
            Text2ndRow: this._t('detail.camSub', '{0} ({1} of {2})', camText, this.selectedVideoIdx + 1, rec.videos.length)
        });
        ui.visible('BTN_DET_CAM', true);
    } else {
        ui.visible('BTN_DET_CAM', false);
    }

    ui.cells('BTN_DET_DELETE', 0, {
        Text1stRow: this._rhmi('Delete Recording'),
        Text2ndRow: rec.canDelete
            ? this._t('detail.deleteSub', 'Remove this clip from the car')
            : this._t('detail.deleteSubReadOnly', 'Archive clip (read-only)')
    });
    ui.enabled('BTN_DET_DELETE', !!rec.canDelete);

    this._setPreviewThumb('DET_PREVIEW', (vid && vid.thumbPath) || rec.thumbPath);
};

DashcamUIController.prototype.onCycleCamera = function () {
    var rec = this.getSelectedClip();
    if (!rec || rec.videos.length <= 1) return;
    this.selectedVideoIdx = (this.selectedVideoIdx + 1) % rec.videos.length;
    this.renderClipDetail();
};

/* ---------------- Native Video Playback Screen ---------------- */

DashcamUIController.prototype.openPlayback = function () {
    var self = this;
    var rec = this.getSelectedClip();
    var vid = this.getSelectedVideo(rec);
    if (!rec || !vid) return Promise.resolve();

    this.playbackActive = true;
    this.playbackDragging = false;
    this.ui.text('PLAYBACK_TITLE', this._clipTitle(rec));
    this.renderPlaybackControls();
    this.renderPlaybackProgress(0, vid.durationSec || rec.durationSec || 0, 0);

    return this.ui.open('PLAYBACK').then(function () {
        return self._setPlaybackSpeedlockState(false);
    }).then(function () {
        return self._setPlaybackVideoSurface(true, vid.thumbPath);
    }).then(function () {
        if (!self.player) return false;
        return self.player.play(vid.filePath, vid.durationSec || rec.durationSec || 0);
    });
};

DashcamUIController.prototype.stopPlayback = function () {
    this.playbackActive = false;
    this.playbackDragging = false;
    if (this.player && typeof this.player.stop === 'function') {
        return this.player.stop();
    }
    return Promise.resolve();
};

DashcamUIController.prototype.renderPlaybackControls = function () {
    var ui = this.ui;
    var playing = this.player && this.player.playerState === 'PLAYER_STATE_PLAY';
    var ppComp = ui.comp('TB_PLAY_PAUSE');
    if (ppComp && typeof ppComp.setValue === 'function') {
        // toolBarButton has cells (no rows): 3-arg setValue(cellName, value, valueType)
        Promise.resolve(ppComp.setValue('ToolbarIcon', playing ? GID_ICON_PAUSE : GID_ICON_PLAY, 'ResourceId')).catch(function () {});
    }
    // Use ui.cells(..., null, ...) so HmiText writes UTF-8 non-ASCII via StringBundle + 3-arg StringId
    var ppLabel = playing ? this._t('playback.pause', 'Pause') : this._t('playback.play', 'Play');
    ui.cells('TB_PLAY_PAUSE', null, { ToolbarText: ppLabel });

    var total = this.scan ? this.scan.items.length : 0;
    ui.enabled('TB_PREV', this.selectedIndex > 0);
    ui.enabled('TB_NEXT', this.selectedIndex >= 0 && this.selectedIndex < total - 1);

    var rec = this.getSelectedClip();
    ui.enabled('TB_DELETE', !!(rec && rec.canDelete));
};

DashcamUIController.prototype.renderPlaybackProgress = function (elapsedSec, totalSec, frac) {
    var comp = this.ui.comp('PLAYBACK_PROGRESS');
    if (!comp || typeof comp.setValue !== 'function') return;
    var left = recordings.formatDuration(elapsedSec);
    var right = recordings.formatDuration(totalSec);
    var f = Math.max(0, Math.min(1, Number(frac) || 0));
    Promise.resolve(comp.setValue(0, 'Progress_TextLeft', left, 'Text')).catch(function () {});
    Promise.resolve(comp.setValue(0, 'Progress_TextRight', right, 'Text')).catch(function () {});
    Promise.resolve(comp.setValue(0, 'Progress_Progress', f, 'Float')).catch(function () {});
};

DashcamUIController.prototype.onPlaybackToggle = function () {
    if (!this.player) return Promise.resolve();
    return this.player.togglePlayPause();
};

DashcamUIController.prototype.onPlaybackStep = function (delta) {
    if (!this.scan || !this.scan.items.length) return Promise.resolve();
    var nextIdx = this.selectedIndex + delta;
    if (nextIdx < 0 || nextIdx >= this.scan.items.length) return Promise.resolve();
    this.selectedIndex = nextIdx;
    this.selectedVideoIdx = 0;

    var rec = this.getSelectedClip();
    var vid = this.getSelectedVideo(rec);
    if (!rec || !vid) return Promise.resolve();

    this.ui.text('PLAYBACK_TITLE', this._clipTitle(rec));
    this.renderClipDetail();
    this.renderPlaybackControls();
    this.renderPlaybackProgress(0, vid.durationSec || rec.durationSec || 0, 0);
    if (this.player) {
        return this.player.play(vid.filePath, vid.durationSec || rec.durationSec || 0);
    }
    return Promise.resolve();
};

DashcamUIController.prototype.onPlaybackSend = function () {
    var self = this;
    return this.stopPlayback().then(function () {
        return self.promptSendFromClip();
    });
};

DashcamUIController.prototype.onPlaybackDelete = function () {
    var self = this;
    return this.stopPlayback().then(function () {
        return self.promptDeleteCurrent('playback');
    });
};

DashcamUIController.prototype.onProgressBarAction = function (ev) {
    if (!ev || !this.player) return;
    var rec = this.getSelectedClip();
    var vid = this.getSelectedVideo(rec);
    var totalSec = (this.player.totalMs > 0 ? Math.round(this.player.totalMs / 1000) : (vid && vid.durationSec) || 0);

    // subType 7 = touch drag value (0..1); subType 6 = release/confirm
    if (ev.subType === 7 && ev.value !== undefined) {
        if (!this.playbackDragging) {
            this.playbackWasPlayingBeforeDrag = this.player.playerState === 'PLAYER_STATE_PLAY';
            this.playbackDragging = true;
            if (this.playbackWasPlayingBeforeDrag) {
                this.player.pressButton('PAUSE');
            }
        }
        this.playbackDragFrac = Math.max(0, Math.min(1, Number(ev.value) || 0));
        this.renderPlaybackProgress(Math.round(this.playbackDragFrac * totalSec), totalSec, this.playbackDragFrac);
    } else if (ev.subType === 6 && this.playbackDragging) {
        this.playbackDragging = false;
        var self = this;
        var resume = this.playbackWasPlayingBeforeDrag;
        var targetFrac = this.playbackDragFrac;
        // BMW MediaPlayer requires PLAY state before setTime applies cleanly (matches oap_drive_recorder).
        var ensurePlaying = this.player.playerState !== 'PLAYER_STATE_PLAY'
            ? this.player.pressButton('PLAY')
            : Promise.resolve();
        ensurePlaying.then(function () {
            return self.player.seekFraction(targetFrac);
        }).then(function () {
            if (!resume && self.player.playerState === 'PLAYER_STATE_PLAY') {
                return self.player.pressButton('PAUSE');
            }
        });
    }
};

/* ---------------- Wireless Send Screen (Optional mgu-localsend) ---------------- */

DashcamUIController.prototype._buildTargetFiles = function (clips, singleVideoIdx) {
    var out = [];
    if (!Array.isArray(clips) || clips.length === 0) return out;
    if (clips.length === 1 && typeof singleVideoIdx === 'number') {
        var rec0 = clips[0];
        var vIdx = (singleVideoIdx >= 0 && singleVideoIdx < rec0.videos.length) ? singleVideoIdx : 0;
        if (rec0.videos[vIdx]) {
            out.push({ rec: rec0, videoIdx: vIdx, vid: rec0.videos[vIdx] });
        }
        return out;
    }
    for (var i = 0; i < clips.length; i++) {
        var rec = clips[i];
        if (!rec || !rec.videos) continue;
        for (var j = 0; j < rec.videos.length; j++) {
            out.push({ rec: rec, videoIdx: j, vid: rec.videos[j] });
        }
    }
    return out;
};

DashcamUIController.prototype.promptSendFromClip = function () {
    var rec = this.getSelectedClip();
    if (!rec) return Promise.resolve();
    var total = (this.scan && this.scan.items) ? this.scan.items.length : 0;
    if (total <= 1) {
        return this.openSendForCurrent();
    }
    this.ui.text('EXP_POP_TITLE', this._rhmi('Send Recordings'));
    this.ui.text('EXP_POP_BODY', this._clipTitle(rec));
    this.ui.text('BTN_EXP_ALL', this._t('export.sendAllBtn', 'Send All ({0})', total));
    return this.ui.open('EXPORT_SCOPE_POPUP');
};

DashcamUIController.prototype.onExportScopeThis = function () {
    var self = this;
    return this.ui.close('EXPORT_SCOPE_POPUP').then(function () {
        return self.openSendForCurrent();
    });
};

DashcamUIController.prototype.onExportScopeAll = function () {
    var self = this;
    return this.ui.close('EXPORT_SCOPE_POPUP').then(function () {
        return self.openSendForAll();
    });
};

DashcamUIController.prototype.onExportScopeSelect = function () {
    var self = this;
    var rec = this.getSelectedClip();
    return this.ui.close('EXPORT_SCOPE_POPUP').then(function () {
        return self.openSelectClips(rec ? rec.id : '');
    });
};

DashcamUIController.prototype.openSendForCurrent = function () {
    var rec = this.getSelectedClip();
    if (!rec) return Promise.resolve();
    return this.openSendWithTargets('single', [rec], this.selectedVideoIdx);
};

DashcamUIController.prototype.openSendForAll = function () {
    var items = (this.scan && this.scan.items) ? this.scan.items.slice() : [];
    if (items.length === 0) return Promise.resolve();
    var mode = items.length > 1 ? 'all' : 'single';
    return this.openSendWithTargets(mode, items, mode === 'single' ? 0 : null);
};

DashcamUIController.prototype.openSendScreen = function () {
    return this.openSendForCurrent();
};

DashcamUIController.prototype.openSendWithTargets = function (mode, clips, singleVideoIdx) {
    var self = this;
    if (this._sendInFlight && this.lsClient) {
        this.sendOpen = true;
        this.renderSendScreen();
        return this.ui.open('SEND_SCREEN');
    }
    var files = this._buildTargetFiles(clips, singleVideoIdx);
    if (files.length === 0) return Promise.resolve();

    this.sendMode = mode || (clips.length > 1 ? 'multi' : 'single');
    this.sendTargetClips = clips.slice();
    this.sendTargetFiles = files;
    this._logSendSpec = null;
    this.sendOpen = true;
    this.sendPhase = 'idle';
    this.sendPercent = 0;
    this.sendPeerAlias = '';
    this._setSendStatus('send.checking', 'Checking wireless sharing...');
    this.sendCancelRequested = false;
    this._sendInFlight = false;

    this.renderSendScreen();
    return this.ui.open('SEND_SCREEN').then(function () {
        return self._connectLocalSend();
    });
};

DashcamUIController.prototype.openSendForLog = function (filePath, title, sizeBytes) {
    var self = this;
    if (this._sendInFlight && this.lsClient) {
        try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {}
        return this.showStatusPopup(
            this._t('send.busyTitle', 'Transfer In Progress'),
            this._t('send.busyLogBody', 'Wait for the current transfer to finish before sending the diagnostic log.')
        );
    }
    this._cleanupStagingFiles();
    this._activeStagingPaths = [filePath];
    this.sendMode = 'log';
    this.sendTargetClips = [];
    this.sendTargetFiles = [];
    this._logSendSpec = { path: filePath, title: title, sizeBytes: sizeBytes };
    this.sendOpen = true;
    this.sendPhase = 'idle';
    this.sendPercent = 0;
    this.sendPeerAlias = '';
    this._setSendStatus('send.checking', 'Checking wireless sharing...');
    this.sendCancelRequested = false;
    this._sendInFlight = false;

    this.renderSendScreen();
    return this.ui.open('SEND_SCREEN').then(function () {
        return self._connectLocalSend();
    });
};

DashcamUIController.prototype._connectLocalSend = function () {
    var self = this;
    if (!this.localsend) {
        this.lsAvailable = false;
        this._setSendStatus('send.err.install', 'Install MGU LocalSend Service from MGU Store to send videos.');
        this.renderSendScreen();
        return Promise.resolve();
    }

    var probePromise;
    if (typeof this.localsend.probeService === 'function') {
        probePromise = this.localsend.probeService({ minVersion: MIN_LOCALSEND_VERSION });
    } else if (typeof this.localsend.isAvailable === 'function') {
        probePromise = this.localsend.isAvailable({ minVersion: MIN_LOCALSEND_VERSION }).then(function (ok) {
            return { available: !!ok, version: '', compatible: !!ok };
        });
    } else {
        this.lsAvailable = false;
        this._setSendStatus('send.err.install', 'Install MGU LocalSend Service from MGU Store to send videos.');
        this.renderSendScreen();
        return Promise.resolve();
    }

    return probePromise.then(function (info) {
        if (!self.sendOpen) return;
        if (!info || !info.available) {
            self.lsAvailable = false;
            self._setSendStatus('send.err.install', 'Install MGU LocalSend Service from MGU Store to send videos.');
            self.renderSendScreen();
            return;
        }
        if (info.compatible === false) {
            self.lsAvailable = false;
            self.lsVersion = info.version || '';
            self.log.warn('LocalSend service v' + (info.version || 'unknown') + ' is older than required v' + MIN_LOCALSEND_VERSION);
            self._setSendStatus('send.err.update', 'Update MGU LocalSend Service in MGU Store to send videos.');
            self.renderSendScreen();
            return;
        }
        self.lsAvailable = true;
        self.lsVersion = info.version || '';
        self._debug('LocalSend service ready v' + (self.lsVersion || 'unknown'));
        self._startLocalSendClient();
    }).catch(function () {
        if (!self.sendOpen) return;
        self.lsAvailable = false;
        self._setSendStatus('send.err.install', 'Install MGU LocalSend Service from MGU Store to send videos.');
        self.renderSendScreen();
    });
};

DashcamUIController.prototype._startLocalSendClient = function () {
    var self = this;
    if (this.lsClient) {
        try { this.lsClient.close(); } catch (e) {}
        this.lsClient = null;
    }

    var ClientCtor = this.localsend.LocalSendClient;
    var client = new ClientCtor({ autoReconnect: false, timeoutMs: 10000 });
    this.lsClient = client;

    client.on('connected', function () {
        if (self.lsClient !== client || !self.sendOpen) return;
        self._setSendStatus('send.searching', 'Searching for nearby devices...');
        self.renderSendScreen();
        var leaseSec = self.sendTargetFiles.length > 1 ? 600 : 180;
        client.startDiscovery(leaseSec).then(function (resp) {
            if (self.lsClient !== client || !self.sendOpen) return;
            if (resp && resp.state) self.lsState = resp.state;
            if (self.lsState && self.lsState.busy) {
                self._setSendStatus('send.err.busy', 'Another transfer is in progress. Wait for it to finish and try again.');
            } else if (self.sendMode === 'log') {
                self._setSendStatus('send.selectLog', 'Select a device below to send the diagnostic log.');
            } else if (self.sendTargetFiles.length > 1) {
                self._setSendStatus('send.selectMulti', 'Select a device below to send {0} videos.', self.sendTargetFiles.length);
            } else {
                self._setSendStatus('send.selectSingle', 'Select a device below to send this video.');
            }
            self.renderSendScreen();
        }).catch(function (err) {
            if (self.lsClient !== client || !self.sendOpen) return;
            self.log.warn('LocalSend startDiscovery failed: ' + (err && err.message || err));
            self.sendPhase = 'error';
            self._setSendError(err);
            self.renderSendScreen();
        });
    });

    client.on('state', function (st) {
        if (self.lsClient !== client) return;
        self.lsState = st;
        var outTr = (st && st.activeTransfer && st.activeTransfer.direction === 'out')
            ? st.activeTransfer
            : null;
        if (self._sendInFlight) {
            if (outTr) {
                self.sendPhase = 'sending';
                self.sendPercent = Number(outTr.percent) || 0;
                self.sendPeerAlias = outTr.peerAlias || self.sendPeerAlias;
                var alias = self.sendPeerAlias || self._t('common.device', 'device');
                if (self.sendCancelRequested || outTr.state === 'cancelled') {
                    self._setSendStatus('send.cancelling', 'Cancelling...');
                } else {
                    var fTotal = Number(outTr.filesTotal) || self.sendTargetFiles.length || 1;
                    var fDone = Number(outTr.filesDone) || 0;
                    if (outTr.state === 'waiting') {
                        if (fTotal > 1) {
                            self._setSendStatus('send.waitingMulti', 'Waiting for {0} to accept {1} videos...', alias, fTotal);
                        } else {
                            self._setSendStatus('send.waitingSingle', 'Waiting for {0} to accept...', alias);
                        }
                    } else if (fTotal > 1) {
                        self._setSendStatus('send.sendingMulti', 'Sending {0} of {1} to {2}... {3}%', Math.min(fDone + 1, fTotal), fTotal, alias, self.sendPercent);
                    } else {
                        self._setSendStatus('send.sendingSingle', 'Sending to {0}... {1}%', alias, self.sendPercent);
                    }
                }
            } else if (self.sendCancelRequested && self.sendPhase === 'sending') {
                self._finishLocalCancel();
                return;
            }
        }
        if (self.sendOpen) self.renderSendScreen();
    });

    client.on('transfer_done', function (ev) {
        if (self.lsClient !== client) return;
        var tr = ev && ev.transfer;
        if (!tr || tr.direction !== 'out') return;
        if (!self._sendInFlight) return;

        self._sendInFlight = false;
        self._cleanupStagingFiles();
        self.sendPhase = 'idle';
        self.sendPercent = 0;

        if (tr.state === 'done') {
            var peerName = tr.peerAlias || self.sendPeerAlias || self._t('common.device', 'device');
            if (self.sendMode === 'log') {
                self._logSendSpec = null;
                self.log.info('Diagnostic log sent to ' + peerName);
                self._setSendStatus('send.logSentStatus', 'Diagnostic log sent to {0}.', peerName);
                if (self.sendOpen) {
                    self.renderSendScreen();
                    self.showStatusPopup(
                        self._t('send.logSentTitle', 'Diagnostic Log Sent'),
                        self._t('send.sentSingle', 'Sent to {0}.', peerName)
                    );
                } else {
                    self.closeSendSession(true);
                }
                return;
            }
            var sentClips = self.sendTargetClips.length ? self.sendTargetClips.slice() : [];
            if (sentClips.length === 0) {
                var fallbackRec = self.getSelectedClip();
                if (fallbackRec) sentClips.push(fallbackRec);
            }
            for (var c = 0; c < sentClips.length; c++) {
                self.sentIds[sentClips[c].id] = true;
            }
            self._lastSentClips = sentClips;
            self._lastSentPeerAlias = peerName;
            self.log.info('Send completed: mode=' + self.sendMode + ' clips=' + sentClips.length + ' bytes=' + (tr.bytesTotal || 0) + ' peer=' + peerName);
            if (sentClips.length > 1) {
                self._setSendStatus('send.sentMulti', 'Sent {0} recordings to {1}.', sentClips.length, self._lastSentPeerAlias);
            } else {
                self._setSendStatus('send.sentSingle', 'Sent to {0}.', self._lastSentPeerAlias);
            }
            self.renderMain();
            self.renderClipDetail();
            self.renderSelectClips();
            if (self.sendOpen) {
                self.renderSendScreen();
                self.openSendDonePopup();
            } else {
                self.closeSendSession(true);
            }
        } else if (tr.state === 'cancelled' || self.sendCancelRequested) {
            self.log.info('Send cancelled: mode=' + self.sendMode);
            self._setSendStatus('send.cancelled', 'Transfer cancelled.');
            if (self.sendOpen) self.renderSendScreen();
            else self.closeSendSession(true);
        } else {
            self.log.warn('LocalSend transfer failed: mode=' + self.sendMode + ' err=' + (tr.error || 'unknown'));
            self.sendPhase = 'error';
            self._setSendError(tr.error || 'Transfer failed.');
            if (self.sendOpen) self.renderSendScreen();
            else self.closeSendSession(true);
        }
    });

    client.on('disconnected', function () {
        if (self.lsClient !== client) return;
        if (!self.sendOpen) {
            self.closeSendSession(true);
            return;
        }
        if (self._sendInFlight || self.sendPhase === 'sending') {
            self._sendInFlight = false;
            self._cleanupStagingFiles();
            self.sendPhase = self.sendCancelRequested ? 'idle' : 'error';
            self.sendPercent = 0;
            if (self.sendCancelRequested) {
                self._setSendStatus('send.cancelled', 'Transfer cancelled.');
            } else {
                self._setSendStatus('send.err.disconnected', 'Connection to wireless sharing was interrupted. Please try again.');
            }
            self.renderSendScreen();
        }
    });

    client.on('socketError', function (err) {
        if (self.lsClient !== client) return;
        self.log.warn('LocalSend socket error: ' + (err && err.message || err));
        if (!self.sendOpen) {
            self.closeSendSession(true);
            return;
        }
        self._sendInFlight = false;
        self._cleanupStagingFiles();
        self.sendPhase = 'error';
        self._setSendError(err);
        self.renderSendScreen();
    });

    client.start();
};

DashcamUIController.prototype._unlinkOneStaging = function (p) {
    if (!p) return;
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
    try { if (fs.existsSync(p + '.part')) fs.unlinkSync(p + '.part'); } catch (e) {}
    this._activeStagingPaths = this._activeStagingPaths.filter(function (x) { return x !== p; });
};

DashcamUIController.prototype._cleanupStagingFiles = function () {
    var list = this._activeStagingPaths.slice();
    this._activeStagingPaths = [];
    for (var i = 0; i < list.length; i++) {
        var p = list[i];
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
        try { if (fs.existsSync(p + '.part')) fs.unlinkSync(p + '.part'); } catch (e) {}
    }
};

DashcamUIController.prototype.closeSendSession = function (forceAbort) {
    this.sendOpen = false;
    if (this._sendInFlight && !forceAbort) {
        // Active upload is underway: release discovery lease and let transfer_done finish in background.
        if (this.lsClient && typeof this.lsClient.stopDiscovery === 'function') {
            this.lsClient.stopDiscovery().catch(function () {});
        }
        return;
    }
    this.sendCancelRequested = true;
    var wasSending = this._sendInFlight;
    this._sendInFlight = false;
    this.sendPhase = 'idle';
    if (this.lsClient) {
        var cl = this.lsClient;
        this.lsClient = null;
        try {
            if (wasSending && typeof cl.cancelTransfer === 'function') {
                cl.cancelTransfer().catch(function () {});
            }
            if (typeof cl.stopDiscovery === 'function') {
                cl.stopDiscovery().catch(function () {});
            }
        } catch (e) {}
        try { cl.close(); } catch (e) {}
    }
    this.lsState = null;
    this._logSendSpec = null;
    this._cleanupStagingFiles();
};

DashcamUIController.prototype.renderSendScreen = function () {
    var ui = this.ui;
    var clips = this.sendTargetClips;
    var files = this.sendTargetFiles;
    var isLog = this.sendMode === 'log';
    var asMp4 = this.getRemuxEnabled();
    var lang = this.getActiveLang();

    if (isLog) {
        var logBytes = (this._logSendSpec && this._logSendSpec.sizeBytes) || 0;
        ui.text('SND_CLIP_HDR', this._t('send.hdrLog', 'Diagnostic Log · {0}', recordings.formatBytes(logBytes)));
    } else if (clips.length > 1) {
        var totalBytes = 0;
        for (var k = 0; k < files.length; k++) totalBytes += files[k].vid.sizeBytes;
        ui.text('SND_CLIP_HDR', this._t('send.hdrMulti', '{0} recordings · {1}', clips.length, recordings.formatBytes(totalBytes)));
    } else if (clips.length === 1 && files.length >= 1) {
        ui.text('SND_CLIP_HDR', this._clipTitle(clips[0]) + ' · ' + recordings.formatBytes(files[0].vid.sizeBytes));
    } else {
        ui.text('SND_CLIP_HDR', this._rhmi('Send Recording'));
    }

    ui.visible('BTN_SND_FORMAT', !isLog);
    if (!isLog) {
        ui.cells('BTN_SND_FORMAT', 0, {
            Text1stRow: this._rhmi('Video Format'),
            Text2ndRow: asMp4
                ? this._t('send.formatSubMp4', 'MP4 · Slower, plays on iPhone & Android')
                : this._t('send.formatSubTs', 'Original (.ts) · Fast')
        });
        ui.enabled('BTN_SND_FORMAT', this.sendPhase !== 'preparing' && this.sendPhase !== 'sending');
    }

    ui.text('SND_STATUS', this._resolveSendMessage());

    var busy = this.sendPhase === 'preparing' || this.sendPhase === 'sending';
    var otherAppBusy = !!(this.lsState && this.lsState.busy && !this._sendInFlight);
    ui.visible('BTN_SND_CANCEL', busy);

    if (otherAppBusy && this.sendPhase === 'idle') {
        ui.text('SND_STATUS', this._t('send.err.busy', 'Another transfer is in progress. Wait for it to finish and try again.'));
    }

    var peers = (this.lsState && Array.isArray(this.lsState.peers)) ? this.lsState.peers : [];
    var showPeers = this.lsAvailable === true;

    ui.visible('SND_DEV_HDR', showPeers);
    ui.visible('BTN_SND_REFRESH', showPeers && !busy);

    if (!showPeers) {
        ui.visible('SND_PEER_EMPTY', false);
        for (var h = 0; h < PEER_SLOTS; h++) ui.visible('SND_PEER_' + h, false);
        return;
    }

    if (peers.length === 0) {
        ui.text('SND_PEER_EMPTY', this._t('send.noPeers', 'No devices found yet. Open LocalSend on your phone and tap Refresh.'));
        ui.visible('SND_PEER_EMPTY', true);
    } else {
        ui.visible('SND_PEER_EMPTY', false);
    }

    for (var i = 0; i < PEER_SLOTS; i++) {
        var slot = 'SND_PEER_' + i;
        if (i < peers.length) {
            var peer = peers[i];
            ui.cells(slot, 0, {
                Text1stRow: peer.alias || peer.ip || this._t('common.device', 'Device'),
                Text2ndRow: peerSubtitle(peer, lang)
            });
            ui.enabled(slot, !busy && !otherAppBusy);
            ui.visible(slot, true);
        } else {
            ui.visible(slot, false);
        }
    }
};

DashcamUIController.prototype.onToggleRemux = function () {
    var next = !this.getRemuxEnabled();
    if (this.settings && typeof this.settings.set === 'function') {
        this.settings.set('remuxMp4', next, 'user');
    }
    this.renderMain();
    this.renderClipDetail();
    this.renderSendScreen();
    this.renderSettings();
};

DashcamUIController.prototype.onToggleSource = function () {
    var next = !this.getIncludeKept();
    if (this.settings && typeof this.settings.set === 'function') {
        this.settings.set('includeKept', next, 'user');
    }
    this.page = 0;
    this.refreshRecordings();
    this.renderSettings();
};

DashcamUIController.prototype.onRefreshPeers = function () {
    if (!this.lsClient || !this.lsClient.connected) {
        return this._connectLocalSend();
    }
    var self = this;
    this._setSendStatus('send.searching', 'Searching for nearby devices...');
    this.renderSendScreen();
    return this.lsClient.refreshPeers().catch(function (err) {
        self.log.warn('LocalSend refreshPeers failed: ' + (err && err.message || err));
        self._setSendError(err);
        self.renderSendScreen();
    });
};

DashcamUIController.prototype.onPeerClick = function (peerIdx) {
    if (this.sendPhase === 'preparing' || this.sendPhase === 'sending') return Promise.resolve();
    if (this.lsState && this.lsState.busy) {
        this._setSendStatus('send.err.busy', 'Another transfer is in progress. Wait for it to finish and try again.');
        this.renderSendScreen();
        return Promise.resolve();
    }
    var peers = (this.lsState && Array.isArray(this.lsState.peers)) ? this.lsState.peers : [];
    if (peerIdx < 0 || peerIdx >= peers.length) return Promise.resolve();
    if (!this.lsClient) return Promise.resolve();

    var peer = peers[peerIdx];
    var self = this;

    // Diagnostic log send: already staged as a tiny temp text file in /tmp.
    if (this.sendMode === 'log') {
        var logSpec = this._logSendSpec;
        if (!logSpec || !logSpec.path) return Promise.resolve();
        this.sendCancelRequested = false;
        this._sendInFlight = true;
        this.sendPhase = 'sending';
        this.sendPercent = 0;
        this.sendPeerAlias = peer.alias || peer.ip || this._t('common.device', 'device');
        this._setSendStatus('send.waitingSingle', 'Waiting for {0} to accept...', this.sendPeerAlias);
        this.renderSendScreen();
        this.log.info('Sending diagnostic log (' + (logSpec.sizeBytes || 0) + ' B) to ' + this.sendPeerAlias);
        return this.lsClient.sendFile(peer.id, logSpec.path, {
            title: logSpec.title,
            mimeType: 'text/plain'
        }).catch(function (err) {
            self._sendInFlight = false;
            self._cleanupStagingFiles();
            self._logSendSpec = null;
            if (!self.sendOpen) return;
            self.log.warn('Diagnostic log send failed: ' + formatErrDetail(err));
            self.sendPhase = 'error';
            self._setSendError(err);
            self.renderSendScreen();
        });
    }

    var files = this.sendTargetFiles.slice();
    if (files.length === 0) return Promise.resolve();

    var asMp4 = this.getRemuxEnabled();
    var mimeType = asMp4 ? 'video/mp4' : 'video/mp2t';
    var totalFiles = files.length;
    var totalInputBytes = 0;
    for (var fi = 0; fi < totalFiles; fi++) {
        totalInputBytes += Number(files[fi].vid && files[fi].vid.sizeBytes) || 0;
    }

    var usedNames = Object.create(null);
    function dedupTitle(name) {
        if (!usedNames[name]) {
            usedNames[name] = 1;
            return name;
        }
        var n = ++usedNames[name];
        var dot = name.lastIndexOf('.');
        return dot > 0 ? name.slice(0, dot) + '_' + n + name.slice(dot) : name + '_' + n;
    }

    this._cleanupStagingFiles();
    this.sendCancelRequested = false;
    this.sendPeerAlias = peer.alias || peer.ip || this._t('common.device', 'device');

    // Default Original (.ts): send source Drive Recorder paths directly (zero copy, zero temp space!).
    // Original paths are NEVER added to _activeStagingPaths so cleanup can never unlink recordings.
    if (!asMp4) {
        var directSpecs = [];
        for (var di = 0; di < totalFiles; di++) {
            var dEntry = files[di];
            directSpecs.push({
                path: dEntry.vid.filePath,
                title: dedupTitle(recordings.buildExportFileName(dEntry.rec, dEntry.videoIdx, false)),
                mimeType: mimeType
            });
        }
        this._sendInFlight = true;
        this.sendPhase = 'sending';
        this.sendPercent = 0;
        if (directSpecs.length > 1) {
            this._setSendStatus('send.waitingMulti', 'Waiting for {0} to accept {1} videos...', this.sendPeerAlias, directSpecs.length);
        } else {
            this._setSendStatus('send.waitingSingle', 'Waiting for {0} to accept...', this.sendPeerAlias);
        }
        this.renderSendScreen();
        this.log.info('Starting direct .ts send: mode=' + this.sendMode + ' files=' + totalFiles +
            ' bytes=' + totalInputBytes + ' peer=' + this.sendPeerAlias);

        var directPromise = directSpecs.length === 1
            ? this.lsClient.sendFile(peer.id, directSpecs[0].path, {
                title: directSpecs[0].title,
                mimeType: directSpecs[0].mimeType
            })
            : this.lsClient.sendMultipleFiles(peer.id, directSpecs);

        return directPromise.catch(function (err) {
            self._sendInFlight = false;
            self._cleanupStagingFiles();
            if (!self.sendOpen) return;
            if (!self.sendCancelRequested) {
                self.log.warn('Send failed (phase=direct_ts): ' + formatErrDetail(err));
            }
            self.sendPhase = self.sendCancelRequested ? 'idle' : 'error';
            if (self.sendCancelRequested) {
                self._setSendStatus('send.cancelled', 'Transfer cancelled.');
            } else {
                self._setSendError(err);
            }
            self.renderSendScreen();
        });
    }

    // Opt-in MP4 conversion: verify /tmp RAM headroom first so we fail cleanly instead of exhausting RAM.
    var uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    var stamp = Date.now();
    try {
        mkdirpSync(this.tmpDir);
    } catch (dirErr) {
        this.log.warn('mkdirpSync tmpDir failed (' + this.tmpDir + '): ' + formatErrDetail(dirErr));
        this.sendPhase = 'error';
        this._setSendError(dirErr);
        this.renderSendScreen();
        return Promise.resolve();
    }

    var freeBytes = typeof this.getFreeBytesFn === 'function' ? this.getFreeBytesFn(this.tmpDir) : -1;
    var neededBytes = totalInputBytes + MP4_TMP_HEADROOM_BYTES;
    if (freeBytes >= 0 && totalInputBytes > 0 && freeBytes < neededBytes) {
        this.log.warn('Insufficient tmp space for MP4 conversion: tmpDir=' + this.tmpDir +
            ' freeBytes=' + freeBytes + ' neededBytes=' + neededBytes + ' files=' + totalFiles);
        this.sendPhase = 'error';
        if (totalFiles > 1) {
            this._setSendStatus(
                'send.err.spaceMulti',
                'Not enough temporary space to convert all {0} videos to MP4 at once. Send fewer clips or switch Video Format to Original (.ts).',
                totalFiles
            );
        } else {
            this._setSendStatus(
                'send.err.spaceSingle',
                'Not enough temporary space on the car to convert this video to MP4. Try switching Video Format to Original (.ts).'
            );
        }
        this.renderSendScreen();
        return Promise.resolve();
    }

    this.log.info('Starting MP4 conversion & send: mode=' + this.sendMode + ' files=' + totalFiles +
        ' bytes=' + totalInputBytes + ' tmpDir=' + this.tmpDir +
        (freeBytes >= 0 ? (' freeBytes=' + freeBytes) : '') + ' peer=' + this.sendPeerAlias);

    this.sendPhase = 'preparing';
    this.sendPercent = 0;
    if (totalFiles > 1) {
        this._setSendStatus('send.convertingMulti', 'Converting {0} of {1} to MP4... {2}%', 1, totalFiles, 0);
    } else {
        this._setSendStatus('send.convertingSingle', 'Converting to MP4... {0}%', 0);
    }
    this.renderSendScreen();

    var stagedSpecs = [];
    var currentPhase = 'remux';

    function prepareAt(idx) {
        if (idx >= totalFiles) return Promise.resolve();
        if (self.sendCancelRequested || !self.sendOpen) {
            return Promise.reject(new Error('Cancelled'));
        }
        var entry = files[idx];
        var exportName = dedupTitle(recordings.buildExportFileName(entry.rec, entry.videoIdx, true));
        var stagePath = path.join(self.tmpDir, 'dashcam_sender_' + uid + '_' + stamp + '_' + idx + '.mp4');
        self._activeStagingPaths.push(stagePath);

        var lastRenderedPct = -1;
        self.sendPercent = 0;
        if (totalFiles > 1) {
            self._setSendStatus('send.convertingMulti', 'Converting {0} of {1} to MP4... {2}%', idx + 1, totalFiles, 0);
        } else {
            self._setSendStatus('send.convertingSingle', 'Converting to MP4... {0}%', 0);
        }
        if (self.sendOpen) self.renderSendScreen();

        var t0 = Date.now();
        var prepOpts = {
            creationTimeMs: entry.rec.timestampMs,
            shouldCancel: function () { return self.sendCancelRequested || !self.sendOpen; },
            onProgress: function (pct) {
                if (pct !== lastRenderedPct && (pct === 100 || pct - lastRenderedPct >= 5 || lastRenderedPct < 0)) {
                    lastRenderedPct = pct;
                    self.sendPercent = pct;
                    if (totalFiles > 1) {
                        self._setSendStatus('send.convertingMulti', 'Converting {0} of {1} to MP4... {2}%', idx + 1, totalFiles, pct);
                    } else {
                        self._setSendStatus('send.convertingSingle', 'Converting to MP4... {0}%', pct);
                    }
                    if (self.sendOpen) self.renderSendScreen();
                }
            }
        };

        return self.remuxFn(entry.vid.filePath, stagePath, prepOpts).then(function (res) {
            self._debug('Remuxed clip ' + (idx + 1) + '/' + totalFiles + ' in ' + (Date.now() - t0) +
                'ms outBytes=' + (res && res.outputBytes || 0) + ' frames=' + (res && res.frames || 0));
            stagedSpecs.push({ path: stagePath, title: exportName, mimeType: mimeType });
            return prepareAt(idx + 1);
        });
    }

    return prepareAt(0).then(function () {
        if (self.sendCancelRequested || !self.sendOpen || !self.lsClient) {
            self._cleanupStagingFiles();
            return;
        }
        currentPhase = 'send_rpc';
        self._sendInFlight = true;
        self.sendPhase = 'sending';
        self.sendPercent = 0;
        if (stagedSpecs.length > 1) {
            self._setSendStatus('send.waitingMulti', 'Waiting for {0} to accept {1} videos...', self.sendPeerAlias, stagedSpecs.length);
        } else {
            self._setSendStatus('send.waitingSingle', 'Waiting for {0} to accept...', self.sendPeerAlias);
        }
        self.renderSendScreen();

        if (stagedSpecs.length === 1) {
            var s0 = stagedSpecs[0];
            return self.lsClient.sendFile(peer.id, s0.path, {
                title: s0.title,
                mimeType: s0.mimeType
            });
        }

        return self.lsClient.sendMultipleFiles(peer.id, stagedSpecs);
    }).catch(function (err) {
        self._sendInFlight = false;
        self._cleanupStagingFiles();
        if (!self.sendOpen) return;
        if (!self.sendCancelRequested) {
            self.log.warn('Send failed (phase=' + currentPhase + ', tmpDir=' + self.tmpDir + '): ' + formatErrDetail(err));
        }
        self.sendPhase = self.sendCancelRequested ? 'idle' : 'error';
        if (self.sendCancelRequested) {
            self._setSendStatus('send.cancelled', 'Transfer cancelled.');
        } else {
            self._setSendError(err);
        }
        self.renderSendScreen();
    });
};

DashcamUIController.prototype._finishLocalCancel = function () {
    this._sendInFlight = false;
    this._cleanupStagingFiles();
    this.sendPhase = 'idle';
    this.sendPercent = 0;
    this._setSendStatus('send.cancelled', 'Transfer cancelled.');
    if (this.sendOpen) this.renderSendScreen();
};

DashcamUIController.prototype.onCancelSend = function () {
    var self = this;
    this.sendCancelRequested = true;
    if (this.sendPhase === 'preparing') {
        this._setSendStatus('send.cancelling', 'Cancelling...');
        this.renderSendScreen();
        return Promise.resolve();
    }
    if (this.sendPhase === 'sending') {
        this._setSendStatus('send.cancelling', 'Cancelling...');
        this.renderSendScreen();
        if (!this.lsClient || typeof this.lsClient.cancelTransfer !== 'function') {
            this._finishLocalCancel();
            return Promise.resolve();
        }
        return this.lsClient.cancelTransfer().then(function (resp) {
            if (!self.sendOpen || self.sendPhase !== 'sending') return;
            var hasActive = !!(resp && resp.state && resp.state.activeTransfer);
            if (!hasActive) {
                self._finishLocalCancel();
            }
        }).catch(function () {
            if (self.sendOpen && self.sendPhase === 'sending') {
                self._finishLocalCancel();
            }
        });
    }
    return Promise.resolve();
};

DashcamUIController.prototype.openSendDonePopup = function () {
    var clips = this._lastSentClips || [];
    var deletable = [];
    for (var i = 0; i < clips.length; i++) {
        if (clips[i] && clips[i].canDelete) deletable.push(clips[i]);
    }
    var peer = this._lastSentPeerAlias || this._t('common.yourDevice', 'your device');
    var totalStock = (this.scan && this.scan.stockCount) || 0;
    var allStockSent = deletable.length > 1 && deletable.length >= totalStock;

    if (clips.length > 1) {
        this.ui.text('DONE_POP_TITLE', this._t('done.titleMulti', '{0} Videos Sent', clips.length));
        var body = allStockSent
            ? this._t('done.bodyAll', 'Sent all {0} recordings to {1}.', clips.length, peer)
            : this._t('done.bodyMulti', 'Sent {0} recordings to {1}.', clips.length, peer);
        if (deletable.length > 0) {
            body += '\n' + (allStockSent
                ? this._t('done.askDeleteAll', 'Delete all {0} recordings from the car?', deletable.length)
                : this._t('done.askDeleteMulti', 'Delete these {0} recordings from the car?', deletable.length));
        }
        this.ui.text('DONE_POP_BODY', body);
        this.ui.text('BTN_DONE_DELETE', allStockSent
            ? this._t('done.btnDeleteAll', 'Delete All ({0})', deletable.length)
            : this._t('done.btnDeleteSent', 'Delete Sent ({0})', deletable.length));
    } else {
        this.ui.text('DONE_POP_TITLE', this._rhmi('Video Sent'));
        var singleBody = this._t('send.sentSingle', 'Sent to {0}.', peer);
        if (deletable.length > 0) {
            singleBody += '\n' + this._t('done.askDeleteSingle', 'Delete this recording from the car?');
        }
        this.ui.text('DONE_POP_BODY', singleBody);
        this.ui.text('BTN_DONE_DELETE', this._rhmi('Delete from Car'));
    }
    this.ui.visible('BTN_DONE_DELETE', deletable.length > 0);
    return this.ui.open('SEND_DONE_POPUP');
};

DashcamUIController.prototype.onDeleteAfterSend = function () {
    var self = this;
    var clips = (this._lastSentClips || []).slice();
    return this.ui.close('SEND_DONE_POPUP').then(function () {
        if (clips.length <= 1) {
            self._deleteOrigin = 'done';
            return self.confirmDeleteCurrent();
        }
        var res = recordings.deleteAllRecordings(clips, self.scanOpts);
        self.selectedIds = Object.create(null);
        self.refreshRecordings();
        self.closeSendSession(true);
        if (res.failed > 0) {
            return self.ui.open('MAIN').then(function () {
                return self.showStatusPopup(
                    self._t('delete.incompleteTitle', 'Delete Incomplete'),
                    self._t(
                        'delete.incompleteBody',
                        'Deleted {0}, failed {1}.\n{2}',
                        res.deleted,
                        res.failed,
                        localizeDeleteError(res.firstErrorCode, res.firstError, self.getActiveLang())
                    )
                );
            });
        }
        return self.ui.open('MAIN');
    });
};

/* ---------------- Delete Flows ---------------- */

DashcamUIController.prototype.promptDeleteCurrent = function (origin) {
    var rec = this.getSelectedClip();
    if (!rec || !rec.canDelete) return Promise.resolve();
    this._deleteOrigin = origin || 'detail';
    var kindFull = rec.kind === 'Crash'
        ? this._t('kind.crashFull', 'Automatic Crash')
        : this._t('kind.eventFull', 'Manual Event');
    this.ui.text('DEL_POP_TITLE', this._rhmi('Delete Recording?'));
    this.ui.text('DEL_POP_BODY', this._clipTitle(rec) + '\n' + kindFull + ' · ' + recordings.formatBytes(rec.totalBytes));
    return this.ui.open('DELETE_POPUP');
};

DashcamUIController.prototype.confirmDeleteCurrent = function () {
    var self = this;
    var rec = this.getSelectedClip();
    var origin = this._deleteOrigin;
    var closeStep = origin === 'done' ? Promise.resolve() : this.ui.close('DELETE_POPUP');

    return closeStep.then(function () {
        if (!rec) return;
        var res = recordings.deleteRecording(rec, self.scanOpts);
        if (!res.ok) {
            self.log.warn('deleteRecording failed (' + (res.code || 'ERR') + '): ' + (res.message || ''));
            return self.showStatusPopup(
                self._t('delete.failedTitle', 'Could Not Delete'),
                localizeDeleteError(res.code, res.message, self.getActiveLang())
            );
        }
        self.refreshRecordings();
        if (origin === 'done') {
            self.closeSendSession(true);
        }
        return self.ui.open('MAIN');
    });
};

DashcamUIController.prototype.promptDeleteAll = function () {
    var sc = this.scan;
    if (!sc || sc.stockCount === 0) {
        return this.showStatusPopup(
            this._t('delete.noRecTitle', 'No Recordings'),
            this._t('delete.noRecBody', 'There are no Drive Recorder videos to delete.')
        );
    }
    this.ui.text('DELALL_POP_TITLE', this._rhmi('Delete All Recordings?'));
    this.ui.text('DELALL_POP_BODY', sc.stockCount === 1
        ? this._t('delete.allBodySingle', 'Delete all {0} Drive Recorder video ({1})?', sc.stockCount, recordings.formatBytes(sc.stockBytes))
        : this._t('delete.allBodyMulti', 'Delete all {0} Drive Recorder videos ({1})?', sc.stockCount, recordings.formatBytes(sc.stockBytes)));
    return this.ui.open('DELETE_ALL_POPUP');
};

DashcamUIController.prototype.confirmDeleteAll = function () {
    var self = this;
    return this.ui.close('DELETE_ALL_POPUP').then(function () {
        var list = (self.scan && self.scan.items) || [];
        var res = recordings.deleteAllRecordings(list, self.scanOpts);
        self.refreshRecordings();
        self.renderSettings();
        if (res.failed > 0) {
            return self.showStatusPopup(
                self._t('delete.incompleteTitle', 'Delete Incomplete'),
                self._t(
                    'delete.incompleteBody',
                    'Deleted {0}, failed {1}.\n{2}',
                    res.deleted,
                    res.failed,
                    localizeDeleteError(res.firstErrorCode, res.firstError, self.getActiveLang())
                )
            );
        }
        return self.showStatusPopup(
            self._t('delete.deletedTitle', 'Recordings Deleted'),
            res.deleted === 1
                ? self._t('delete.removedSingle', 'Removed {0} recording.', res.deleted)
                : self._t('delete.removedMulti', 'Removed {0} recordings.', res.deleted)
        );
    });
};

/* ---------------- Settings, Diagnostic Logs, About & Status Popup ---------------- */

DashcamUIController.prototype.onToggleDebugLog = function () {
    var next = !this.getDebugLogEnabled();
    if (this.settings && typeof this.settings.set === 'function') {
        this.settings.set('debugLog', next, 'user');
    }
    this.log.info('Diagnostic logging ' + (next ? 'enabled' : 'disabled'));
    this.renderSettings();
};

DashcamUIController.prototype._readAppLogTail = function (maxBytes) {
    if (!this.dataDir) return '';
    var p = path.join(this.dataDir, 'dashcam_sender.log');
    var prev = p + '.1';
    var parts = [];
    try { if (fs.existsSync(prev)) parts.push(fs.readFileSync(prev, 'utf8')); } catch (e) {}
    try { if (fs.existsSync(p)) parts.push(fs.readFileSync(p, 'utf8')); } catch (e) {}
    var text = parts.join('');
    if (text.length > maxBytes) {
        var sliced = text.slice(text.length - maxBytes);
        var nl = sliced.indexOf('\n');
        return nl >= 0 ? sliced.slice(nl + 1) : sliced;
    }
    return text;
};

DashcamUIController.prototype.onSendDiagnosticLog = function () {
    var sc = this.scan || { stockCount: 0, stockMax: 10, stockBytes: 0, keptAvailable: false, keptCount: 0 };
    var tmpFree = typeof this.getFreeBytesFn === 'function' ? this.getFreeBytesFn(this.tmpDir) : -1;
    var dataFree = (this.dataDir && typeof this.getFreeBytesFn === 'function') ? this.getFreeBytesFn(this.dataDir) : -1;
    var appTail = this._readAppLogTail(48 * 1024);
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

    var detLang = this.getDetectedLanguage();
    var langSummary = this.getLanguageSetting() + ' -> ' + this.getActiveLang() +
        (detLang && detLang.source ? (' (' + detLang.source + ':' + detLang.enumName + ')') : '');

    var report = [
        '=== Dashcam Sender Diagnostic Log ===',
        'Timestamp: ' + new Date().toISOString(),
        'App Version: ' + this.version,
        'Language: ' + langSummary,
        'LocalSend Service Version: ' + (this.lsVersion || 'not probed yet'),
        'Video Format: ' + (this.getRemuxEnabled() ? 'MP4' : 'Original (.ts)'),
        'Verbose Logging: ' + (this.getDebugLogEnabled() ? 'on' : 'off'),
        'Stock Clips: ' + sc.stockCount + ' / ' + sc.stockMax + ' (' + recordings.formatBytes(sc.stockBytes) + ')',
        'Kept Archive: ' + (sc.keptAvailable ? (sc.keptCount + ' clips') : 'not present'),
        'Staging Dir: ' + this.tmpDir + (tmpFree >= 0 ? (' (free: ' + recordings.formatBytes(tmpFree) + ')') : ''),
        'Data Dir Free: ' + (dataFree >= 0 ? recordings.formatBytes(dataFree) : 'unknown'),
        '',
        '--- App Log (dashcam_sender.log) ---',
        appTail || '(empty)',
        ''
    ].join('\n');

    try {
        mkdirpSync(this.tmpDir);
        var uid = typeof process.getuid === 'function' ? process.getuid() : 0;
        var tmpPath = path.join(this.tmpDir, 'dashcam_sender_' + uid + '_log_' + Date.now() + '.txt');
        fs.writeFileSync(tmpPath, report, { encoding: 'utf8', mode: 0o640 });
        return this.openSendForLog(tmpPath, 'dashcam_sender_log_' + stamp + '.txt', Buffer.byteLength(report, 'utf8'));
    } catch (err) {
        this.log.warn('onSendDiagnosticLog failed: ' + formatErrDetail(err));
        return this.showStatusPopup(
            this._t('settings.logErrTitle', 'Log Unavailable'),
            this._t('settings.logErrBody', 'Could not prepare the diagnostic log right now.')
        );
    }
};

DashcamUIController.prototype.renderSettings = function () {
    var ui = this.ui;
    var sc = this.scan || { stockCount: 0, stockMax: 10, stockBytes: 0, keptAvailable: false, keptCount: 0 };
    var langMode = this.getLanguageSetting();
    var langValueText = langMode === 'en'
        ? this._t('settings.langEn', 'English')
        : (langMode === 'zh-CN'
            ? this._t('settings.langZhCN', '简体中文')
            : this._t('settings.langAuto', 'Auto (iDrive)'));

    ui.cells('SET_LANGUAGE', 0, {
        Text1stRow: this._rhmi('Language'),
        Text2ndRow: langValueText
    });

    ui.cells('SET_REMUX', 0, {
        Text1stRow: this._rhmi('Convert to MP4'),
        Text2ndRow: this.getRemuxEnabled()
            ? this._t('settings.remuxOn', 'On · Slower on iDrive, plays in iPhone Photos')
            : this._t('settings.remuxOff', 'Off · Sends original .ts (fast)')
    });

    if (sc.keptAvailable) {
        ui.cells('SET_SOURCE', 0, {
            Text1stRow: this._rhmi('Recording Source'),
            Text2ndRow: this.getIncludeKept()
                ? this._t('settings.sourceBoth', 'Drive Recorder + Archive ({0})', sc.stockCount + sc.keptCount)
                : this._t('settings.sourceStock', 'Drive Recorder Only ({0} / {1})', sc.stockCount, sc.stockMax)
        });
        ui.visible('SET_SOURCE', true);
    } else {
        ui.visible('SET_SOURCE', false);
    }

    ui.cells('SET_STORAGE', 0, {
        Text1stRow: this._t('settings.storageTitle', 'Drive Recorder Storage'),
        Text2ndRow: this._t('main.counter', '{0} / {1} recordings · {2}', sc.stockCount, sc.stockMax, recordings.formatBytes(sc.stockBytes))
    });

    ui.cells('SET_DELETE_ALL', 0, {
        Text1stRow: this._rhmi('Delete All Recordings'),
        Text2ndRow: sc.stockCount > 0
            ? this._t('settings.deleteAllSub', 'Clear all {0} Drive Recorder videos', sc.stockCount)
            : this._t('settings.deleteAllEmpty', 'No recordings saved')
    });
    ui.enabled('SET_DELETE_ALL', sc.stockCount > 0);

    ui.cells('SET_DEBUG_LOG', 0, {
        Text1stRow: this._rhmi('Diagnostic Logging'),
        Text2ndRow: this.getDebugLogEnabled()
            ? this._t('settings.debugOn', 'On · Detailed activity saved for troubleshooting')
            : this._t('settings.debugOff', 'Off · Basic errors only')
    });

    ui.cells('SET_SEND_LOG', 0, {
        Text1stRow: this._rhmi('Send Diagnostic Log'),
        Text2ndRow: this._t('settings.sendLogSub', 'Send troubleshooting log to your phone')
    });

    ui.cells('SET_ABOUT', 0, {
        Text1stRow: this._rhmi('About'),
        Text2ndRow: this._t('settings.aboutSub', 'Dashcam Sender v{0}', this.version)
    });
};

DashcamUIController.prototype.renderAbout = function () {
    this._aboutRendered = true;
    var sc = this.scan || { stockCount: 0, stockMax: 10, stockBytes: 0 };
    var fallbackBody = [
        'Dashcam Sender v{0}',
        '',
        'Browse, play, convert to MP4, send wirelessly to your phone, and manage BMW Drive Recorder videos.',
        '',
        'Drive Recorder capacity: up to {1} recordings ({2} currently saved).',
        '',
        'Wireless transfers require MGU LocalSend Service from MGU Store.',
        '',
        'Open-Source Licenses:',
        '- Dashcam Sender: MIT License',
        '- MGU LocalSend Client: MIT License',
        '- idrive7-apps kit: MIT License'
    ].join('\n');
    this.ui.text('ABT_BODY', this._t('about.body', fallbackBody, this.version, sc.stockMax, sc.stockCount));
};

DashcamUIController.prototype.showStatusPopup = function (title, body) {
    this.ui.text('ST_POP_TITLE', title || this._t('common.notice', 'Notice'));
    this.ui.text('ST_POP_BODY', body || '');
    return this.ui.open('STATUS_POPUP');
};

DashcamUIController.prototype.onVehicleSleep = function () {
    this.stopPlayback();
    this.closeSendSession(true);
};

DashcamUIController.prototype.shutdown = function () {
    this.closeSendSession(true);
    if (this.player && typeof this.player.shutdown === 'function') {
        return this.player.shutdown();
    }
    return Promise.resolve();
};

module.exports = {
    MIN_LOCALSEND_VERSION: MIN_LOCALSEND_VERSION,
    DashcamUIController: DashcamUIController,
    friendlySendError: friendlySendError
};
