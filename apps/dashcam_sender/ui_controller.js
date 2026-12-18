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

var PAGE_SIZE = 10;
var PEER_SLOTS = 5;
var MIN_LOCALSEND_VERSION = '0.2.5';
var MP4_TMP_HEADROOM_BYTES = 32 * 1024 * 1024; // Keep at least 32 MB free in /tmp RAM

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

function peerSubtitle(peer) {
    var parts = [];
    if (peer.deviceModel) parts.push(peer.deviceModel);
    else if (peer.deviceType) {
        var t = String(peer.deviceType);
        parts.push(t.charAt(0).toUpperCase() + t.slice(1));
    }
    if (peer.trusted) parts.push('Trusted');
    return parts.length ? parts.join(' · ') : 'Nearby device';
}

function friendlySendError(err) {
    if (err && err.status === 409) {
        return 'Another transfer is in progress. Wait for it to finish and try again.';
    }
    var raw = err && err.message ? String(err.message) : String(err || '');
    if (!raw) return 'Could not send video. Please try again.';
    if (/Cancelled/i.test(raw)) return 'Transfer cancelled.';
    if (/CarPlay|Wi-Fi|wifi/i.test(raw)) return 'Connect your phone to CarPlay or car Wi-Fi first.';
    if (/Declined/i.test(raw)) return 'Transfer was declined on the receiving device.';
    if (/currently in progress|another transfer/i.test(raw)) {
        return 'Another transfer is in progress. Wait for it to finish and try again.';
    }
    if (/busy/i.test(raw)) return 'The receiving device is busy with another transfer.';
    if (/PIN/i.test(raw)) return 'The receiving device requires a PIN.';
    if (/no longer available/i.test(raw)) return 'Device is no longer nearby. Refresh and try again.';
    if (/Not enough temporary space to convert/i.test(raw)) return raw;
    if (/ENOSPC|EDQUOT|disk quota|no space/i.test(raw)) return 'Not enough temporary space on the car to prepare this video.';
    if (/EACCES|permission denied/i.test(raw)) return 'Could not access this video file. Please try again.';
    if (/Encrypted/i.test(raw)) return 'This video cannot be converted to MP4. Switch Video Format to Original (.ts).';
    if (/H\.264|Unsupported|No video|not a valid/i.test(raw)) {
        return 'Could not convert this video to MP4. Try switching Video Format to Original (.ts).';
    }
    if (/ENOENT|ECONNREFUSED|not running|timed out/i.test(raw)) {
        return 'Install MGU LocalSend Service from MGU Store to send videos.';
    }
    if (/ECONNRESET|EPIPE|network|socket|unreachable/i.test(raw)) {
        return 'Connection to the device was interrupted. Please try again.';
    }
    return 'Could not send video. Please try again.';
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
}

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
                self.showStatusPopup('Playback Unavailable', msg || 'Could not play this recording.');
            }
        });
    }

    this._sweepStaleStagingFiles();
    this.log.info('dashcam_sender started v' + this.version + ' tmpDir=' + this.tmpDir + ' remuxMp4=' + this.getRemuxEnabled() + ' debugLog=' + this.getDebugLogEnabled());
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
    if (!sc) return 'Drive Recorder';
    var base = sc.stockCount + ' / ' + sc.stockMax + ' recordings · ' + recordings.formatBytes(sc.stockBytes);
    if (sc.keptAvailable && this.getIncludeKept()) {
        base += ' (+' + sc.keptCount + ' archive)';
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
            ? 'No Drive Recorder videos saved yet.'
            : 'Drive Recorder storage not found on this car.');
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
                rec.kind === 'Crash' ? 'Crash' : 'Event',
                rec.durationSec ? rec.durationSec + 's' : 'Video',
                recordings.formatBytes(rec.totalBytes)
            ];
            if (rec.source === 'kept') subParts.push('Archive');
            if (this.sentIds[rec.id]) subParts.push('Sent');
            ui.cells(slot, 0, {
                Text1stRow: rec.displayTitle,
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
            Text1stRow: 'Send All Recordings',
            Text2ndRow: items.length + (items.length === 1 ? ' clip · ' : ' clips · ') + recordings.formatBytes(allBytes)
        });
        ui.visible('BTN_SEND_ALL', true);
    } else {
        ui.visible('BTN_SEND_ALL', false);
    }

    if (items.length >= 2) {
        ui.cells('BTN_SELECT_MULTI', 0, {
            Text1stRow: 'Select Recordings',
            Text2ndRow: 'Pick multiple clips to send or delete'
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
        Text1stRow: 'Settings',
        Text2ndRow: this.getRemuxEnabled() ? 'Convert to MP4: On' : 'Convert to MP4: Off'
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
    var ui = this.ui;
    var items = (this.scan && this.scan.items) || [];
    var selClips = this.getMultiSelectedClips();
    var selBytes = 0;
    var deletableCount = 0;
    for (var s = 0; s < selClips.length; s++) {
        selBytes += selClips[s].totalBytes;
        if (selClips[s].canDelete) deletableCount++;
    }

    ui.text('SEL_SUMMARY', selClips.length + ' of ' + items.length + ' selected' +
        (selClips.length > 0 ? ' · ' + recordings.formatBytes(selBytes) : ''));

    var totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (this.selectPage >= totalPages) this.selectPage = totalPages - 1;
    var start = this.selectPage * PAGE_SIZE;

    for (var i = 0; i < PAGE_SIZE; i++) {
        var idx = start + i;
        var slot = 'SEL_' + i;
        if (idx < items.length) {
            var rec = items[idx];
            var label = rec.displayTitle + ' · ' + recordings.formatBytes(rec.totalBytes);
            if (this.sentIds[rec.id]) label += ' · Sent';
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
    ui.text('BTN_SEL_TOGGLE_ALL', allSelected ? 'Clear Selection' : 'Select All');

    ui.cells('BTN_SEL_SEND', 0, {
        Text1stRow: 'Send Selected',
        Text2ndRow: selClips.length > 0
            ? 'Send ' + selClips.length + (selClips.length === 1 ? ' recording (' : ' recordings (') + recordings.formatBytes(selBytes) + ')'
            : 'Select one or more recordings above'
    });
    ui.enabled('BTN_SEL_SEND', selClips.length > 0);

    ui.cells('BTN_SEL_DELETE', 0, {
        Text1stRow: 'Delete Selected',
        Text2ndRow: deletableCount > 0
            ? 'Remove ' + deletableCount + (deletableCount === 1 ? ' recording' : ' recordings') + ' from the car'
            : 'Select recordings to delete'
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
    this.ui.text('DELBAT_POP_TITLE', deletable.length === 1 ? 'Delete Recording?' : 'Delete Selected Recordings?');
    this.ui.text('DELBAT_POP_BODY',
        'Delete ' + deletable.length + ' selected ' + (deletable.length === 1 ? 'recording' : 'recordings') +
        ' (' + recordings.formatBytes(totalBytes) + ')?');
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
                'Delete Incomplete',
                'Deleted ' + res.deleted + ', failed ' + res.failed + '.\n' + res.firstError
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

    ui.text('DET_HEADER', rec.displayTitle);

    var lines = [];
    var line1 = rec.kindLabel + (vid && vid.durationSec ? ' · ' + vid.durationSec + 's' : '');
    if (vid) line1 += ' · ' + recordings.formatBytes(vid.sizeBytes);
    lines.push(line1);

    var line2 = vid ? vid.cameraLabel : 'Video';
    if (rec.maxKmh !== null && rec.maxKmh !== undefined) {
        line2 += ' · Peak ' + rec.maxKmh + ' km/h';
    }
    if (this.sentIds[rec.id]) {
        line2 += ' · Sent';
    }
    lines.push(line2);
    ui.text('DET_META', lines.join('\n'));

    ui.cells('BTN_DET_PLAY', 0, {
        Text1stRow: 'Play Video',
        Text2ndRow: 'Watch full screen on iDrive'
    });

    ui.cells('BTN_DET_SEND', 0, {
        Text1stRow: 'Send to Phone',
        Text2ndRow: this.getRemuxEnabled()
            ? 'MP4 · Slower on iDrive, plays in iPhone Photos'
            : 'Original (.ts) · Fast transfer'
    });

    if (rec.videos.length > 1 && vid) {
        ui.cells('BTN_DET_CAM', 0, {
            Text1stRow: 'Camera View',
            Text2ndRow: vid.cameraLabel + ' (' + (this.selectedVideoIdx + 1) + ' of ' + rec.videos.length + ')'
        });
        ui.visible('BTN_DET_CAM', true);
    } else {
        ui.visible('BTN_DET_CAM', false);
    }

    ui.cells('BTN_DET_DELETE', 0, {
        Text1stRow: 'Delete Recording',
        Text2ndRow: rec.canDelete ? 'Remove this clip from the car' : 'Archive clip (read-only)'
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
    this.ui.text('PLAYBACK_TITLE', rec.displayTitle);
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
        Promise.resolve(ppComp.setValue('ToolbarText', playing ? 'Pause' : 'Play', 'Text')).catch(function () {});
    }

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

    this.ui.text('PLAYBACK_TITLE', rec.displayTitle);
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
    this.ui.text('EXP_POP_TITLE', 'Send Recordings');
    this.ui.text('EXP_POP_BODY', rec.displayTitle);
    this.ui.text('BTN_EXP_ALL', 'Send All (' + total + ')');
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
    this.sendMessage = 'Checking wireless sharing...';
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
        return this.showStatusPopup('Transfer In Progress', 'Wait for the current transfer to finish before sending the diagnostic log.');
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
    this.sendMessage = 'Checking wireless sharing...';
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
        this.sendMessage = 'Install MGU LocalSend Service from MGU Store to send videos.';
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
        this.sendMessage = 'Install MGU LocalSend Service from MGU Store to send videos.';
        this.renderSendScreen();
        return Promise.resolve();
    }

    return probePromise.then(function (info) {
        if (!self.sendOpen) return;
        if (!info || !info.available) {
            self.lsAvailable = false;
            self.sendMessage = 'Install MGU LocalSend Service from MGU Store to send videos.';
            self.renderSendScreen();
            return;
        }
        if (info.compatible === false) {
            self.lsAvailable = false;
            self.lsVersion = info.version || '';
            self.log.warn('LocalSend service v' + (info.version || 'unknown') + ' is older than required v' + MIN_LOCALSEND_VERSION);
            self.sendMessage = 'Update MGU LocalSend Service in MGU Store to send videos.';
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
        self.sendMessage = 'Install MGU LocalSend Service from MGU Store to send videos.';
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
        self.sendMessage = 'Searching for nearby devices...';
        self.renderSendScreen();
        var leaseSec = self.sendTargetFiles.length > 1 ? 600 : 180;
        client.startDiscovery(leaseSec).then(function (resp) {
            if (self.lsClient !== client || !self.sendOpen) return;
            if (resp && resp.state) self.lsState = resp.state;
            if (self.lsState && self.lsState.busy) {
                self.sendMessage = 'Another transfer is in progress. Wait for it to finish and try again.';
            } else if (self.sendMode === 'log') {
                self.sendMessage = 'Select a device below to send the diagnostic log.';
            } else {
                self.sendMessage = self.sendTargetFiles.length > 1
                    ? 'Select a device below to send ' + self.sendTargetFiles.length + ' videos.'
                    : 'Select a device below to send this video.';
            }
            self.renderSendScreen();
        }).catch(function (err) {
            if (self.lsClient !== client || !self.sendOpen) return;
            self.log.warn('LocalSend startDiscovery failed: ' + (err && err.message || err));
            self.sendPhase = 'error';
            self.sendMessage = friendlySendError(err);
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
                var alias = self.sendPeerAlias || 'device';
                if (self.sendCancelRequested || outTr.state === 'cancelled') {
                    self.sendMessage = 'Cancelling...';
                } else {
                    var fTotal = Number(outTr.filesTotal) || self.sendTargetFiles.length || 1;
                    var fDone = Number(outTr.filesDone) || 0;
                    if (outTr.state === 'waiting') {
                        self.sendMessage = fTotal > 1
                            ? 'Waiting for ' + alias + ' to accept ' + fTotal + ' videos...'
                            : 'Waiting for ' + alias + ' to accept...';
                    } else {
                        self.sendMessage = fTotal > 1
                            ? 'Sending ' + Math.min(fDone + 1, fTotal) + ' of ' + fTotal + ' to ' + alias + '... ' + self.sendPercent + '%'
                            : 'Sending to ' + alias + '... ' + self.sendPercent + '%';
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
            var peerName = tr.peerAlias || self.sendPeerAlias || 'device';
            if (self.sendMode === 'log') {
                self._logSendSpec = null;
                self.log.info('Diagnostic log sent to ' + peerName);
                self.sendMessage = 'Diagnostic log sent to ' + peerName + '.';
                if (self.sendOpen) {
                    self.renderSendScreen();
                    self.showStatusPopup('Diagnostic Log Sent', 'Sent to ' + peerName + '.');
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
            self.sendMessage = sentClips.length > 1
                ? 'Sent ' + sentClips.length + ' recordings to ' + self._lastSentPeerAlias + '.'
                : 'Sent to ' + self._lastSentPeerAlias + '.';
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
            self.sendMessage = 'Transfer cancelled.';
            if (self.sendOpen) self.renderSendScreen();
            else self.closeSendSession(true);
        } else {
            self.log.warn('LocalSend transfer failed: mode=' + self.sendMode + ' err=' + (tr.error || 'unknown'));
            self.sendPhase = 'error';
            self.sendMessage = friendlySendError(tr.error || 'Transfer failed.');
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
            self.sendMessage = self.sendCancelRequested
                ? 'Transfer cancelled.'
                : 'Connection to wireless sharing was interrupted. Please try again.';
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
        self.sendMessage = friendlySendError(err);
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

    if (isLog) {
        var logBytes = (this._logSendSpec && this._logSendSpec.sizeBytes) || 0;
        ui.text('SND_CLIP_HDR', 'Diagnostic Log · ' + recordings.formatBytes(logBytes));
    } else if (clips.length > 1) {
        var totalBytes = 0;
        for (var k = 0; k < files.length; k++) totalBytes += files[k].vid.sizeBytes;
        ui.text('SND_CLIP_HDR', clips.length + ' recordings · ' + recordings.formatBytes(totalBytes));
    } else if (clips.length === 1 && files.length >= 1) {
        ui.text('SND_CLIP_HDR', clips[0].displayTitle + ' · ' + recordings.formatBytes(files[0].vid.sizeBytes));
    } else {
        ui.text('SND_CLIP_HDR', 'Send Recording');
    }

    ui.visible('BTN_SND_FORMAT', !isLog);
    if (!isLog) {
        ui.cells('BTN_SND_FORMAT', 0, {
            Text1stRow: 'Video Format',
            Text2ndRow: asMp4 ? 'MP4 · Slower, plays on iPhone & Android' : 'Original (.ts) · Fast'
        });
        ui.enabled('BTN_SND_FORMAT', this.sendPhase !== 'preparing' && this.sendPhase !== 'sending');
    }

    ui.text('SND_STATUS', this.sendMessage || 'Ready');

    var busy = this.sendPhase === 'preparing' || this.sendPhase === 'sending';
    var otherAppBusy = !!(this.lsState && this.lsState.busy && !this._sendInFlight);
    ui.visible('BTN_SND_CANCEL', busy);

    if (otherAppBusy && this.sendPhase === 'idle') {
        ui.text('SND_STATUS', 'Another transfer is in progress. Wait for it to finish and try again.');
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
        ui.text('SND_PEER_EMPTY', 'No devices found yet. Open LocalSend on your phone and tap Refresh.');
        ui.visible('SND_PEER_EMPTY', true);
    } else {
        ui.visible('SND_PEER_EMPTY', false);
    }

    for (var i = 0; i < PEER_SLOTS; i++) {
        var slot = 'SND_PEER_' + i;
        if (i < peers.length) {
            var peer = peers[i];
            ui.cells(slot, 0, {
                Text1stRow: peer.alias || peer.ip || 'Device',
                Text2ndRow: peerSubtitle(peer)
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
    this.sendMessage = 'Searching for nearby devices...';
    this.renderSendScreen();
    return this.lsClient.refreshPeers().catch(function (err) {
        self.log.warn('LocalSend refreshPeers failed: ' + (err && err.message || err));
        self.sendMessage = friendlySendError(err);
        self.renderSendScreen();
    });
};

DashcamUIController.prototype.onPeerClick = function (peerIdx) {
    if (this.sendPhase === 'preparing' || this.sendPhase === 'sending') return Promise.resolve();
    if (this.lsState && this.lsState.busy) {
        this.sendMessage = 'Another transfer is in progress. Wait for it to finish and try again.';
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
        this.sendPeerAlias = peer.alias || peer.ip || 'device';
        this.sendMessage = 'Waiting for ' + this.sendPeerAlias + ' to accept...';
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
            self.sendMessage = friendlySendError(err);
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
    this.sendPeerAlias = peer.alias || peer.ip || 'device';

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
        this.sendMessage = directSpecs.length > 1
            ? 'Waiting for ' + this.sendPeerAlias + ' to accept ' + directSpecs.length + ' videos...'
            : 'Waiting for ' + this.sendPeerAlias + ' to accept...';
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
            self.sendMessage = self.sendCancelRequested ? 'Transfer cancelled.' : friendlySendError(err);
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
        this.sendMessage = friendlySendError(dirErr);
        this.renderSendScreen();
        return Promise.resolve();
    }

    var freeBytes = typeof this.getFreeBytesFn === 'function' ? this.getFreeBytesFn(this.tmpDir) : -1;
    var neededBytes = totalInputBytes + MP4_TMP_HEADROOM_BYTES;
    if (freeBytes >= 0 && totalInputBytes > 0 && freeBytes < neededBytes) {
        this.log.warn('Insufficient tmp space for MP4 conversion: tmpDir=' + this.tmpDir +
            ' freeBytes=' + freeBytes + ' neededBytes=' + neededBytes + ' files=' + totalFiles);
        this.sendPhase = 'error';
        this.sendMessage = totalFiles > 1
            ? 'Not enough temporary space to convert all ' + totalFiles + ' videos to MP4 at once. Send fewer clips or switch Video Format to Original (.ts).'
            : 'Not enough temporary space on the car to convert this video to MP4. Try switching Video Format to Original (.ts).';
        this.renderSendScreen();
        return Promise.resolve();
    }

    this.log.info('Starting MP4 conversion & send: mode=' + this.sendMode + ' files=' + totalFiles +
        ' bytes=' + totalInputBytes + ' tmpDir=' + this.tmpDir +
        (freeBytes >= 0 ? (' freeBytes=' + freeBytes) : '') + ' peer=' + this.sendPeerAlias);

    this.sendPhase = 'preparing';
    this.sendPercent = 0;
    this.sendMessage = totalFiles > 1
        ? 'Converting 1 of ' + totalFiles + ' to MP4... 0%'
        : 'Converting to MP4... 0%';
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
        var prefix = totalFiles > 1
            ? 'Converting ' + (idx + 1) + ' of ' + totalFiles + ' to MP4... '
            : 'Converting to MP4... ';
        self.sendPercent = 0;
        self.sendMessage = prefix + '0%';
        if (self.sendOpen) self.renderSendScreen();

        var t0 = Date.now();
        var prepOpts = {
            creationTimeMs: entry.rec.timestampMs,
            shouldCancel: function () { return self.sendCancelRequested || !self.sendOpen; },
            onProgress: function (pct) {
                if (pct !== lastRenderedPct && (pct === 100 || pct - lastRenderedPct >= 5 || lastRenderedPct < 0)) {
                    lastRenderedPct = pct;
                    self.sendPercent = pct;
                    self.sendMessage = prefix + pct + '%';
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
        self.sendMessage = stagedSpecs.length > 1
            ? 'Waiting for ' + self.sendPeerAlias + ' to accept ' + stagedSpecs.length + ' videos...'
            : 'Waiting for ' + self.sendPeerAlias + ' to accept...';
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
        self.sendMessage = self.sendCancelRequested ? 'Transfer cancelled.' : friendlySendError(err);
        self.renderSendScreen();
    });
};

DashcamUIController.prototype._finishLocalCancel = function () {
    this._sendInFlight = false;
    this._cleanupStagingFiles();
    this.sendPhase = 'idle';
    this.sendPercent = 0;
    this.sendMessage = 'Transfer cancelled.';
    if (this.sendOpen) this.renderSendScreen();
};

DashcamUIController.prototype.onCancelSend = function () {
    var self = this;
    this.sendCancelRequested = true;
    if (this.sendPhase === 'preparing') {
        this.sendMessage = 'Cancelling...';
        this.renderSendScreen();
        return Promise.resolve();
    }
    if (this.sendPhase === 'sending') {
        this.sendMessage = 'Cancelling...';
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
    var peer = this._lastSentPeerAlias || 'your device';
    var totalStock = (this.scan && this.scan.stockCount) || 0;
    var allStockSent = deletable.length > 1 && deletable.length >= totalStock;

    if (clips.length > 1) {
        this.ui.text('DONE_POP_TITLE', clips.length + ' Videos Sent');
        var body = (allStockSent ? 'Sent all ' + clips.length + ' recordings' : 'Sent ' + clips.length + ' recordings') + ' to ' + peer + '.';
        if (deletable.length > 0) {
            body += '\nDelete ' + (allStockSent ? 'all ' + deletable.length + ' recordings' : 'these ' + deletable.length + ' recordings') + ' from the car?';
        }
        this.ui.text('DONE_POP_BODY', body);
        this.ui.text('BTN_DONE_DELETE', allStockSent ? 'Delete All (' + deletable.length + ')' : 'Delete Sent (' + deletable.length + ')');
    } else {
        this.ui.text('DONE_POP_TITLE', 'Video Sent');
        this.ui.text('DONE_POP_BODY', 'Sent to ' + peer + '.' +
            (deletable.length > 0 ? '\nDelete this recording from the car?' : ''));
        this.ui.text('BTN_DONE_DELETE', 'Delete from Car');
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
                    'Delete Incomplete',
                    'Deleted ' + res.deleted + ', failed ' + res.failed + '.\n' + res.firstError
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
    this.ui.text('DEL_POP_TITLE', 'Delete Recording?');
    this.ui.text('DEL_POP_BODY', rec.displayTitle + '\n' + rec.kindLabel + ' · ' + recordings.formatBytes(rec.totalBytes));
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
            return self.showStatusPopup('Could Not Delete', res.message || 'Unable to delete recording.');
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
        return this.showStatusPopup('No Recordings', 'There are no Drive Recorder videos to delete.');
    }
    this.ui.text('DELALL_POP_TITLE', 'Delete All Recordings?');
    this.ui.text('DELALL_POP_BODY',
        'Delete all ' + sc.stockCount + ' Drive Recorder ' +
        (sc.stockCount === 1 ? 'video' : 'videos') +
        ' (' + recordings.formatBytes(sc.stockBytes) + ')?');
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
                'Delete Incomplete',
                'Deleted ' + res.deleted + ', failed ' + res.failed + '.\n' + res.firstError
            );
        }
        return self.showStatusPopup(
            'Recordings Deleted',
            'Removed ' + res.deleted + ' ' + (res.deleted === 1 ? 'recording' : 'recordings') + '.'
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

    var report = [
        '=== Dashcam Sender Diagnostic Log ===',
        'Timestamp: ' + new Date().toISOString(),
        'App Version: ' + this.version,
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
        return this.showStatusPopup('Log Unavailable', 'Could not prepare the diagnostic log right now.');
    }
};

DashcamUIController.prototype.renderSettings = function () {
    var ui = this.ui;
    var sc = this.scan || { stockCount: 0, stockMax: 10, stockBytes: 0, keptAvailable: false, keptCount: 0 };

    ui.cells('SET_REMUX', 0, {
        Text1stRow: 'Convert to MP4',
        Text2ndRow: this.getRemuxEnabled()
            ? 'On · Slower on iDrive, plays in iPhone Photos'
            : 'Off · Sends original .ts (fast)'
    });

    if (sc.keptAvailable) {
        ui.cells('SET_SOURCE', 0, {
            Text1stRow: 'Recording Source',
            Text2ndRow: this.getIncludeKept()
                ? 'Drive Recorder + Archive (' + (sc.stockCount + sc.keptCount) + ')'
                : 'Drive Recorder Only (' + sc.stockCount + ' / ' + sc.stockMax + ')'
        });
        ui.visible('SET_SOURCE', true);
    } else {
        ui.visible('SET_SOURCE', false);
    }

    ui.cells('SET_STORAGE', 0, {
        Text1stRow: 'Drive Recorder Storage',
        Text2ndRow: sc.stockCount + ' / ' + sc.stockMax + ' recordings · ' + recordings.formatBytes(sc.stockBytes)
    });

    ui.cells('SET_DELETE_ALL', 0, {
        Text1stRow: 'Delete All Recordings',
        Text2ndRow: sc.stockCount > 0 ? 'Clear all ' + sc.stockCount + ' Drive Recorder videos' : 'No recordings saved'
    });
    ui.enabled('SET_DELETE_ALL', sc.stockCount > 0);

    ui.cells('SET_DEBUG_LOG', 0, {
        Text1stRow: 'Diagnostic Logging',
        Text2ndRow: this.getDebugLogEnabled()
            ? 'On · Detailed activity saved for troubleshooting'
            : 'Off · Basic errors only'
    });

    ui.cells('SET_SEND_LOG', 0, {
        Text1stRow: 'Send Diagnostic Log',
        Text2ndRow: 'Send troubleshooting log to your phone'
    });

    ui.cells('SET_ABOUT', 0, {
        Text1stRow: 'About',
        Text2ndRow: 'Dashcam Sender v' + this.version
    });
};

DashcamUIController.prototype.renderAbout = function () {
    var sc = this.scan || { stockCount: 0, stockMax: 10, stockBytes: 0 };
    var body = [
        'Dashcam Sender v' + this.version,
        '',
        'Browse, play, convert to MP4, send wirelessly to your phone, and manage BMW Drive Recorder videos.',
        '',
        'Drive Recorder capacity: up to ' + sc.stockMax + ' recordings (' + sc.stockCount + ' currently saved).',
        '',
        'Wireless transfers require MGU LocalSend Service from MGU Store.',
        '',
        'Open-Source Licenses:',
        '- Dashcam Sender: MIT License',
        '- MGU LocalSend Client: MIT License',
        '- idrive7-apps kit: MIT License'
    ].join('\n');
    this.ui.text('ABT_BODY', body);
};

DashcamUIController.prototype.showStatusPopup = function (title, body) {
    this.ui.text('ST_POP_TITLE', title || 'Notice');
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
