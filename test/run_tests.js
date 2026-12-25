'use strict';
/**
 * run_tests.js - Automated test suite for Dashcam Sender (Node 8+ compatible).
 *
 * Covers:
 *   1. Drive Recorder clip scanning, counter (N / 10), metadata privacy, and safe deletion.
 *   2. Streaming low-memory MPEG-TS -> faststart MP4 remuxer & raw TS copy + cancellation.
 *   3. Native BMW video player (MediaPlayer + CommandControl + PAUSE->STOP workaround).
 *   4. End-to-end RHMI UI controller flows (browse, thumbnail preview, playback, send, delete).
 *   5. Built MGU Store .tgz package verification (startUpGroups, icons, RHMI XML, no oap-sdk).
 */
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var cp = require('child_process');
var EventEmitter = require('events');

var APP_DIR = path.resolve(__dirname, '..', 'apps', 'dashcam_sender');
var recordings = require(path.join(APP_DIR, 'recordings'));
var tsRemux = require(path.join(APP_DIR, 'ts_remux'));
var h264Cavlc = require(path.join(APP_DIR, 'h264_cavlc'));
var playerMod = require(path.join(APP_DIR, 'player'));
var uiMod = require(path.join(APP_DIR, 'ui_controller'));
var i18n = require(path.join(APP_DIR, 'i18n'));
var hmiTextMod = require(path.resolve(__dirname, '..', 'vendor', 'mgu-kit', 'runtime', 'hmi_text'));

var passed = 0;
var failed = 0;
var queue = [];

function test(name, fn) {
    queue.push({ name: name, fn: fn });
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(p) {
    if (!fs.existsSync(p)) return;
    var st = fs.lstatSync(p);
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach(function (f) { rmrf(path.join(p, f)); });
        fs.rmdirSync(p);
    } else {
        fs.unlinkSync(p);
    }
}

/* ---------------- Synthetic valid H.264 MPEG-TS builder ---------------- */

function writePtsBytes(buf, off, marker, val) {
    buf[off] = (marker << 4) | (((val / 536870912) & 0x07) << 1) | 1;
    var mid = Math.floor(val / 32768) & 0x7fff;
    buf[off + 1] = (mid >> 7) & 0xff;
    buf[off + 2] = ((mid & 0x7f) << 1) | 1;
    var lo = val & 0x7fff;
    buf[off + 3] = (lo >> 7) & 0xff;
    buf[off + 4] = ((lo & 0x7f) << 1) | 1;
}

function makeTsPacket(pid, pusi, cc, payload) {
    var pkt = Buffer.alloc(188, 0xff);
    pkt[0] = 0x47;
    pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    var maxPayload = 184;
    if (payload.length < maxPayload) {
        var stuff = maxPayload - payload.length;
        pkt[3] = 0x30 | (cc & 0x0f);
        pkt[4] = stuff - 1;
        if (stuff > 1) pkt[5] = 0x00;
        payload.copy(pkt, 4 + stuff);
    } else {
        pkt[3] = 0x10 | (cc & 0x0f);
        payload.copy(pkt, 4, 0, maxPayload);
    }
    return pkt;
}

function buildSyntheticH264Ts(opts) {
    opts = opts || {};
    var packets = [];
    // PAT (PID 0) -> PMT PID 0x100
    var pat = Buffer.from([
        0x00,                   // pointer_field
        0x00, 0xb0, 0x0d,       // table_id=0, section_length=13
        0x00, 0x01, 0xc1, 0x00, 0x00,
        0x00, 0x01, 0xe1, 0x00, // program 1 -> PMT 0x100
        0x00, 0x00, 0x00, 0x00  // CRC placeholder
    ]);
    packets.push(makeTsPacket(0x0000, true, 0, pat));

    // PMT (PID 0x100) -> H.264 (0x1b) on PID 0x101
    var pmt = Buffer.from([
        0x00,                   // pointer_field
        0x02, 0xb0, 0x12,       // table_id=2, section_length=18
        0x00, 0x01, 0xc1, 0x00, 0x00,
        0xe1, 0x01,             // PCR PID 0x101
        0xf0, 0x00,             // program_info_length = 0
        0x1b, 0xe1, 0x01, 0xf0, 0x00, // H.264 stream on PID 0x101
        0x00, 0x00, 0x00, 0x00  // CRC placeholder
    ]);
    packets.push(makeTsPacket(0x0100, true, 0, pmt));

    // Real Baseline 1280x720 SPS & PPS bytes
    var sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x20, 0xf1, 0x83, 0x19, 0x60]);
    var pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    var sc4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);
    var aud = Buffer.from([0x09, 0xf0]);
    var sei = Buffer.from([0x06, 0x05, 0x04, 0xaa, 0xbb, 0xcc, 0x80]);
    var eos = Buffer.from([0x0b]);
    var idr = Buffer.alloc(420, 0xaa);
    idr[0] = 0x65; // IDR slice
    var pSlice = Buffer.alloc(210, 0xbb);
    pSlice[0] = 0x41; // non-IDR slice

    var frames = [
        // Leading non-IDR frame BEFORE SPS/PPS/IDR -> should be trimmed cleanly
        { pts: 90000, dts: 90000, data: Buffer.concat([sc4, pSlice]) },
        // Frame 0: AUD + SPS + PPS + SEI + IDR + trailing EOS (SEI & EOS must be stripped!)
        { pts: 96000, dts: 96000, data: Buffer.concat([sc4, aud, sc4, sps, sc4, pps, sc4, sei, sc4, idr, sc4, eos]) },
        // Frame 1: P-frame (with PTS > DTS if reordered)
        { pts: opts.bFrames ? 108000 : 102000, dts: 102000, data: Buffer.concat([sc4, pSlice]) },
        // Frame 2: P-frame
        { pts: 108000, dts: 108000, data: Buffer.concat([sc4, pSlice]) }
    ];
    var extra = Number(opts.extraFrames) || 0;
    for (var xf = 0; xf < extra; xf++) {
        var t = 114000 + xf * 6000;
        frames.push({ pts: t, dts: t, data: Buffer.concat([sc4, pSlice]) });
    }

    var cc = 0;
    for (var i = 0; i < frames.length; i++) {
        var fr = frames[i];
        var pesHdr = Buffer.alloc(19);
        pesHdr[0] = 0x00; pesHdr[1] = 0x00; pesHdr[2] = 0x01; pesHdr[3] = 0xe0;
        pesHdr[4] = 0x00; pesHdr[5] = 0x00;
        pesHdr[6] = 0x80;
        pesHdr[7] = 0xc0; // PTS + DTS present
        pesHdr[8] = 10;
        writePtsBytes(pesHdr, 9, 0x03, fr.pts);
        writePtsBytes(pesHdr, 14, 0x01, fr.dts);

        var pes = Buffer.concat([pesHdr, fr.data]);
        var off = 0;
        var first = true;
        while (off < pes.length) {
            var chunk = pes.slice(off, Math.min(pes.length, off + 184));
            packets.push(makeTsPacket(0x0101, first, cc++, chunk));
            first = false;
            off += chunk.length;
        }
    }

    return Buffer.concat(packets);
}

/* ---------------- Fake RHMI UI & LocalSend mocks ---------------- */

function createFakeUi() {
    var textMap = Object.create(null);
    var cellsMap = Object.create(null);
    var visibleMap = Object.create(null);
    var enabledMap = Object.create(null);
    var checkedMap = Object.create(null);
    var clickHandlers = Object.create(null);
    var visHandlers = [];
    var openStates = [];
    var closedStates = [];
    var comps = Object.create(null);
    var registeredResources = [];
    var rhmiUpdates = [];
    var stringBundleState = Object.create(null);
    var stringBundlePatches = [];
    var fakeStringBundle = {
        strings: stringBundleState,
        patches: stringBundlePatches,
        setStrings: function (map) {
            stringBundlePatches.push(Object.assign({}, map));
            Object.keys(map || {}).forEach(function (k) { stringBundleState[k] = map[k]; });
            return Promise.resolve();
        }
    };

    function getComp(name) {
        if (!comps[name]) {
            var ee = new EventEmitter();
            ee.values = Object.create(null);
            ee.id = Object.keys(comps).length + 1;
            ee.getId = function () { return ee.id; };
            ee.getStringBundle = function () { return fakeStringBundle; };
            ee.setValue = function (a, b, c, d) {
                if (arguments.length === 3) {
                    ee.values[a] = { argc: 3, val: b, type: c };
                } else {
                    ee.values[b] = { argc: 4, row: a, val: c, type: d };
                }
                return Promise.resolve();
            };
            comps[name] = ee;
        }
        return comps[name];
    }

    var rb = {
        handles: Object.create(null),
        getResourceHandle: function (uri) { return rb.handles[uri] || null; },
        createResourceHandles: function (uris) {
            uris.forEach(function (u) {
                registeredResources.push(u);
                rb.handles[u] = 'HANDLE:' + u;
            });
            return Promise.resolve(uris.map(function (u) { return rb.handles[u]; }));
        }
    };

    var ui = {
        textMap: textMap,
        cellsMap: cellsMap,
        visibleMap: visibleMap,
        enabledMap: enabledMap,
        checkedMap: checkedMap,
        openStates: openStates,
        closedStates: closedStates,
        registeredResources: registeredResources,
        rhmiUpdates: rhmiUpdates,
        stringBundle: fakeStringBundle,
        rhmi: {
            getResourceBundle: function () { return rb; },
            update: function (arr) { rhmiUpdates.push(arr); return Promise.resolve(); }
        },
        comp: getComp,
        text: function (name, val) { textMap[name] = val; return Promise.resolve(); },
        cells: function (name, row, obj) {
            cellsMap[name] = Object.assign({}, obj);
            var c = getComp(name);
            Object.keys(obj || {}).forEach(function (k) {
                if (row === null || row === undefined) {
                    c.setValue(k, obj[k], 'Text');
                } else {
                    c.setValue(row, k, obj[k], 'Text');
                }
            });
            return Promise.resolve();
        },
        visible: function (name, on) { visibleMap[name] = !!on; return Promise.resolve(); },
        enabled: function (name, on) { enabledMap[name] = !!on; return Promise.resolve(); },
        checked: function (name, on) { checkedMap[name] = !!on; return Promise.resolve(); },
        onClick: function (name, fn) { clickHandlers[name] = fn; },
        onVisible: function (fn) { visHandlers.push(fn); },
        open: function (name) { openStates.push(name); return Promise.resolve(); },
        close: function (name) { closedStates.push(name); return Promise.resolve(); },
        click: function (name, ev) {
            assert(clickHandlers[name], 'missing click handler: ' + name);
            return Promise.resolve(clickHandlers[name](ev || {}));
        },
        emitVisible: function (name, vis) {
            visHandlers.forEach(function (fn) { fn(name, vis); });
        }
    };
    return ui;
}

function createFakeSettings(init) {
    var vals = Object.assign({ remuxMp4: false, includeKept: false }, init || {});
    return {
        get: function (k) { return vals[k]; },
        set: function (k, v) { vals[k] = v; }
    };
}

/* ---------------- 1. Recordings Manager Tests ---------------- */

test('recordings: scans BMW folders, parses metadata privately, enforces 10-clip max counter', function () {
    var root = makeTempDir('ds-rec-');
    var kept = makeTempDir('ds-kept-');
    try {
        var c1 = path.join(root, '03.10.2025_11_52_49_Event');
        fs.mkdirSync(c1);
        fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts'), Buffer.alloc(4096));
        fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
        fs.writeFileSync(path.join(c1, '20251003_115250_Metadata.json'), JSON.stringify([{
            VIN: 'WBA00000000000001',
            entries: [
                { id: 1, date: ' 3.10.2025', time: '11:52:50', velocity: 42.3, latitude: 37.0001, longitude: -122.0001 },
                { id: 2, date: ' 3.10.2025', time: '11:53:09', velocity: 88.7, latitude: 37.0002, longitude: -122.0002 }
            ]
        }]));

        var c2 = path.join(root, '19.04.2026_19_20_15_Crash');
        fs.mkdirSync(c2);
        fs.writeFileSync(path.join(c2, '20260419_192015(40sec)_DriveRecorder_Crash_front.ts'), Buffer.alloc(2048));
        fs.writeFileSync(path.join(c2, '20260419_192015(40sec)_DriveRecorder_Crash_rear.ts'), Buffer.alloc(2048));

        var k1 = path.join(kept, '01.01.2025_08_00_00_Event');
        fs.mkdirSync(k1);
        fs.writeFileSync(path.join(k1, '20250101_080000(40sec)_DriveRecorder_Event_all_cameras.ts'), Buffer.alloc(1024));

        var sc = recordings.scanRecordings({ stockDir: root, keptDir: kept, includeKept: false });
        assert.strictEqual(sc.stockCount, 2);
        assert.strictEqual(sc.stockMax, 10);
        assert.strictEqual(sc.keptAvailable, true);
        assert.strictEqual(sc.keptCount, 1);
        assert.strictEqual(sc.items.length, 2);

        // Newest first: 2026 Crash before 2025 Event
        assert.strictEqual(sc.items[0].kind, 'Crash');
        assert.strictEqual(sc.items[0].videos.length, 2);
        assert.strictEqual(sc.items[0].videos[0].cameraLabel, 'Front Camera');
        assert.strictEqual(sc.items[0].videos[1].cameraLabel, 'Rear Camera');

        assert.strictEqual(sc.items[1].kind, 'Event');
        assert.strictEqual(sc.items[1].durationSec, 20);
        assert.strictEqual(sc.items[1].maxKmh, 89);
        assert(sc.items[1].thumbPath.endsWith('.jpg'));
        // Privacy check: VIN and GPS must never appear in serialized recording object
        var serialized = JSON.stringify(sc.items[1]);
        assert.strictEqual(serialized.indexOf('WBA00000000000001'), -1);
        assert.strictEqual(serialized.indexOf('37.0001'), -1);

        // Include kept archive clips (read-only)
        var scAll = recordings.scanRecordings({ stockDir: root, keptDir: kept, includeKept: true });
        assert.strictEqual(scAll.items.length, 3);
        assert.strictEqual(scAll.items[2].source, 'kept');
        assert.strictEqual(scAll.items[2].canDelete, false);

        // Export filename formatting
        assert.strictEqual(
            recordings.buildExportFileName(sc.items[1], 0, true),
            'DriveRecorder_2025-10-03_11-52-49_Event.mp4'
        );
        assert.strictEqual(
            recordings.buildExportFileName(sc.items[0], 1, false),
            'DriveRecorder_2026-04-19_19-20-15_Crash_rear_camera.ts'
        );

        // Safe delete refuses read-only kept clips & outside paths
        var rKeep = recordings.deleteRecording(scAll.items[2], { stockDir: root });
        assert.strictEqual(rKeep.ok, false);
        assert.strictEqual(rKeep.code, 'READONLY');

        var rEscape = recordings.deleteRecording({ dirPath: kept, canDelete: true }, { stockDir: root });
        assert.strictEqual(rEscape.ok, false);
        assert.strictEqual(rEscape.code, 'EPERM');

        // Delete valid stock clip
        var rDel = recordings.deleteRecording(sc.items[1], { stockDir: root });
        assert.strictEqual(rDel.ok, true);
        assert.strictEqual(fs.existsSync(c1), false);

        // Delete all remaining stock clips
        var rAll = recordings.deleteAllRecordings(scAll.items, { stockDir: root });
        assert.strictEqual(rAll.deleted, 2); // c1 alreadyGone=true counts ok, c2 deleted; kept skipped
        assert.strictEqual(fs.existsSync(c2), false);
        assert.strictEqual(fs.existsSync(k1), true);
    } finally {
        rmrf(root);
        rmrf(kept);
    }
});

/* ---------------- 2. Streaming TS -> MP4 Remuxer Tests ---------------- */

test('ts_remux: losslessly remuxes H.264 TS to iPhone-compatible chunked faststart MP4', function () {
    var dir = makeTempDir('ds-remux-');
    var src = path.join(dir, 'clip.ts');
    var dst = path.join(dir, 'clip.mp4');
    fs.writeFileSync(src, buildSyntheticH264Ts({ bFrames: true, extraFrames: 20 }));

    var progressVals = [];
    return tsRemux.remuxTsToMp4(src, dst, {
        creationTimeMs: Date.UTC(2026, 3, 19, 19, 20, 15),
        onProgress: function (p) { progressVals.push(p); }
    }).then(function (res) {
        assert.strictEqual(res.frames, 23); // leading non-IDR trimmed cleanly
        assert.strictEqual(res.width, 1280);
        assert.strictEqual(res.height, 720);
        assert.strictEqual(res.codec, 'avc1.42c01f');
        assert(progressVals.length >= 2 && progressVals[progressVals.length - 1] === 100);

        var mp4 = fs.readFileSync(dst);
        assert.strictEqual(mp4.length, res.outputBytes);
        // Faststart box order: ftyp (mp42) -> moov -> mdat
        assert.strictEqual(mp4.slice(4, 8).toString('ascii'), 'ftyp');
        assert.strictEqual(mp4.slice(8, 12).toString('ascii'), 'mp42');
        var ftypLen = mp4.readUInt32BE(0);
        assert.strictEqual(mp4.slice(ftypLen + 4, ftypLen + 8).toString('ascii'), 'moov');
        var moovLen = mp4.readUInt32BE(ftypLen);
        var mdatPos = ftypLen + moovLen;
        assert.strictEqual(mp4.slice(mdatPos + 4, mdatPos + 8).toString('ascii'), 'mdat');
        var mdatLen = mp4.readUInt32BE(mdatPos);
        assert.strictEqual(mdatPos + mdatLen, mp4.length);

        // Verify Apple-standard boxes (ctts, edts/elst, pasp, btrt) and multi-chunk stco
        var moovBuf = mp4.slice(ftypLen, mdatPos);
        assert(moovBuf.indexOf(Buffer.from('ctts', 'ascii')) >= 0, 'missing ctts');
        assert(moovBuf.indexOf(Buffer.from('edts', 'ascii')) >= 0, 'missing edts');
        assert(moovBuf.indexOf(Buffer.from('elst', 'ascii')) >= 0, 'missing elst');
        assert(moovBuf.indexOf(Buffer.from('pasp', 'ascii')) >= 0, 'missing pasp');
        assert(moovBuf.indexOf(Buffer.from('btrt', 'ascii')) >= 0, 'missing btrt');
        var stcoIdx = moovBuf.indexOf(Buffer.from('stco', 'ascii'));
        assert(stcoIdx >= 0);
        var chunkCount = moovBuf.readUInt32BE(stcoIdx + 8);
        assert.strictEqual(chunkCount, 2, '23 frames should split into 2 chunks (15 + 8)');
        var stcoVal0 = moovBuf.readUInt32BE(stcoIdx + 12);
        assert.strictEqual(stcoVal0, mdatPos + 8);

        // Verify SEI & EOS were stripped: first sample in mdat starts directly with 4-byte length = 420 + 0x65 (IDR)
        assert.strictEqual(mp4.readUInt32BE(mdatPos + 8), 420);
        assert.strictEqual(mp4[mdatPos + 12], 0x65);
        rmrf(dir);
    }).catch(function (err) {
        rmrf(dir);
        throw err;
    });
});

test('ts_remux: cancellation cleans up partial files and copyToTempAsync matches bytes', function () {
    var dir = makeTempDir('ds-copy-');
    var src = path.join(dir, 'clip.ts');
    var dstMp4 = path.join(dir, 'cancelled.mp4');
    var dstTs = path.join(dir, 'copied.ts');
    var raw = buildSyntheticH264Ts();
    fs.writeFileSync(src, raw);

    return tsRemux.remuxTsToMp4(src, dstMp4, {
        shouldCancel: function () { return true; }
    }).then(function () {
        throw new Error('Expected cancellation error');
    }, function (err) {
        assert(/Cancelled/i.test(err.message));
        assert.strictEqual(fs.existsSync(dstMp4), false);
        assert.strictEqual(fs.existsSync(dstMp4 + '.part'), false);
        return tsRemux.copyToTempAsync(src, dstTs);
    }).then(function (res) {
        assert.strictEqual(res.outputBytes, raw.length);
        assert(fs.readFileSync(dstTs).equals(raw));
        rmrf(dir);
    }).catch(function (err) {
        rmrf(dir);
        throw err;
    });
});

/* ---------------- 3. Native Video Player Tests ---------------- */

test('player: connects audio, plays file, handles sinkNotification & PAUSE->STOP workaround', function () {
    var calls = [];
    var mpHandlers = Object.create(null);
    var amEvents = Object.create(null);
    var mpProxy = { name: 'MP' };
    var amProxy = { name: 'AM' };

    var fakeSignals = {
        watch: function (iface, inst, handlers) {
            if (iface === playerMod.IFACE_MP) {
                mpHandlers = handlers;
                return Promise.resolve({ proxy: mpProxy, shutdown: function () { return Promise.resolve(); } });
            }
            return Promise.resolve({ proxy: amProxy, shutdown: function () { return Promise.resolve(); } });
        },
        on: function (proxy, name, fn) {
            if (proxy === amProxy) amEvents[name] = fn;
            return Promise.resolve();
        },
        call: function (proxy, method, params) {
            calls.push({ proxy: proxy.name, method: method, params: params });
            if (proxy === amProxy && method === 'connect') {
                return Promise.resolve({ amError: 'E_OK', mainConnectionID: 77 });
            }
            return Promise.resolve({ EntError: 'OK', amError: 'E_OK' });
        }
    };

    var p = new playerMod.NativeVideoPlayer({ signals: fakeSignals });
    var progressEvents = [];
    p.on('progress', function (ev) { progressEvents.push(ev); });

    return p.play('/mnt/share/ent/driverecorder/x/a.ts', 20).then(function (ok) {
        assert.strictEqual(ok, true);
        assert.strictEqual(calls[0].method, 'connect');
        assert.deepStrictEqual(calls[0].params, { sourceID: 1041, sinkID: 1024 });
        assert.strictEqual(calls[1].method, 'playFile');
        assert.strictEqual(calls[1].params.path, '/mnt/share/ent/driverecorder/x/a.ts');
        assert.strictEqual(calls[1].params.languageCode, 7695972);
        assert.strictEqual(calls[2].method, 'setTime');
        assert.strictEqual(calls[2].params.newTimeElapsed, 1);

        // Simulate MediaPlayer reporting PLAY and time update
        mpHandlers.playerState('PLAYER_STATE_PLAY');
        mpHandlers.currentItemTime({ elapsed: 5000, total: 20000 });
        assert.strictEqual(progressEvents[progressEvents.length - 1].elapsedSec, 5);
        assert.strictEqual(progressEvents[progressEvents.length - 1].fraction, 0.25);

        // Simulate AudioManager sinkNotification (type 67, value 1)
        amEvents.sinkNotification({ sinkID: 1024, notification: { type: 67, value: 1 } });
        var soundCall = calls.filter(function (c) { return c.method === 'setMainSinkSoundProperty'; })[0];
        assert(soundCall);
        assert.deepStrictEqual(soundCall.params, { sinkID: 1024, soundProperty: { type: 26, value: 1 } });

        // Pause, then stop -> must send PLAY PRESS+RELEASE before STOP PRESS+RELEASE!
        mpHandlers.playerState('PLAYER_STATE_PAUSE');
        calls.length = 0;
        return p.stop();
    }).then(function () {
        var btnSeq = calls
            .filter(function (c) { return c.method === 'sendButtonEvent'; })
            .map(function (c) { return c.params.button + ':' + c.params.action; });
        assert.deepStrictEqual(btnSeq, ['PLAY:PRESS', 'PLAY:RELEASE', 'STOP:PRESS', 'STOP:RELEASE']);
        var disc = calls.filter(function (c) { return c.method === 'disconnect'; })[0];
        assert(disc);
        assert.strictEqual(disc.params.mainConnectionID, 77);
    });
});

/* ---------------- 4. UI Controller E2E Flow Tests ---------------- */

test('ui_controller: browse, thumbnail preview, play, send MP4 + cleanup + delete-after-send', function () {
    var root = makeTempDir('ds-ui-rec-');
    var tmpDir = makeTempDir('ds-ui-tmp-');
    var uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    var staleStage = path.join(tmpDir, 'dashcam_sender_' + uid + '_stale.mp4');
    fs.writeFileSync(staleStage, 'orphan');
    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    var c2 = path.join(root, '19.04.2026_19_20_15_Crash');
    fs.mkdirSync(c1);
    fs.mkdirSync(c2);
    fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts'), buildSyntheticH264Ts());
    fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    fs.writeFileSync(path.join(c2, '20260419_192015(40sec)_DriveRecorder_Crash_all_cameras.ts'), buildSyntheticH264Ts());
    fs.writeFileSync(path.join(c2, '20260419_192015(40sec)_DriveRecorder_Crash_all_cameras.jpg'), Buffer.from([0xff, 0xd8, 0xff]));

    var ui = createFakeUi();
    var settings = createFakeSettings(); // defaults to remuxMp4: false (original .ts)
    var playedFiles = [];
    var stopCount = 0;

    var fakePlayer = new EventEmitter();
    fakePlayer.playerState = 'PLAYER_STATE_STOP';
    fakePlayer.totalMs = 40000;
    fakePlayer.play = function (fp) {
        playedFiles.push(fp);
        fakePlayer.playerState = 'PLAYER_STATE_PLAY';
        fakePlayer.emit('state', 'PLAYER_STATE_PLAY');
        return Promise.resolve(true);
    };
    fakePlayer.stop = function () {
        stopCount++;
        fakePlayer.playerState = 'PLAYER_STATE_STOP';
        return Promise.resolve();
    };
    fakePlayer.togglePlayPause = function () { return Promise.resolve(); };
    fakePlayer.pressButton = function () { return Promise.resolve(); };
    fakePlayer.seekFraction = function () { return Promise.resolve(); };
    fakePlayer.shutdown = function () { return Promise.resolve(); };

    var sentCalls = [];
    var closedClients = 0;
    var activeMockClient = null;
    function MockLocalSendClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeMockClient = this;
    }
    MockLocalSendClient.prototype = Object.create(EventEmitter.prototype);
    MockLocalSendClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockLocalSendClient.prototype.startDiscovery = function () {
        var st = {
            active: true,
            discovering: true,
            peers: [{ id: 'PEER1', alias: 'Chyiz iPhone', deviceModel: 'iPhone', trusted: true }]
        };
        return Promise.resolve({ ok: true, state: st });
    };
    MockLocalSendClient.prototype.stopDiscovery = function () {
        return Promise.resolve({ ok: true });
    };
    MockLocalSendClient.prototype.sendFile = function (peerId, fp, meta) {
        sentCalls.push({ peerId: peerId, path: fp, meta: meta, exists: fs.existsSync(fp) });
        return Promise.resolve({ ok: true });
    };
    MockLocalSendClient.prototype.cancelTransfer = function () { return Promise.resolve({ ok: true }); };
    MockLocalSendClient.prototype.refreshPeers = function () { return Promise.resolve({ ok: true }); };
    MockLocalSendClient.prototype.close = function () { closedClients++; this.connected = false; };

    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: settings,
        player: fakePlayer,
        localsend: {
            probeService: function (o) {
                assert.strictEqual(o.minVersion, uiMod.MIN_LOCALSEND_VERSION);
                return Promise.resolve({ available: true, version: '0.2.4', compatible: true });
            },
            LocalSendClient: MockLocalSendClient
        },
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });

    ctrl.init();
    assert.strictEqual(fs.existsSync(staleStage), false, 'init must sweep orphaned staging files');
    assert.strictEqual(ctrl.getRemuxEnabled(), false, 'default format must be original .ts');
    assert(ui.textMap.LIST_SUMMARY.indexOf('2 / 10 recordings') === 0);
    assert.strictEqual(ui.visibleMap.REC_0, true);
    assert.strictEqual(ui.visibleMap.REC_1, true);
    assert.strictEqual(ui.visibleMap.REC_2, false);

    // BMW RHMI focus event on REC_1 updates REC_PREVIEW thumbnail
    ui.comp('REC_1').emit('focus', { focus: true, row: 0 });

    // Click first recording (2026 Crash) -> CLIP_DETAIL -> Play Video -> PLAYBACK
    return new Promise(function (r) { setTimeout(r, 15); }).then(function () {
        assert(ui.comp('REC_PREVIEW').values.Illustration.val.indexOf('20251003_115250') >= 0);
        return ctrl.onRecordingClick(0);
    }).then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'CLIP_DETAIL');
        return ui.click('BTN_DET_PLAY');
    }).then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'PLAYBACK');
        assert.strictEqual(playedFiles.length, 1);
        assert.strictEqual(ui.comp('PLAYBACK_VIDEO').values.Illustration.val, 'gid://GID_DYNAMIC_ENT_USB_VIDEOPICTURE');
        // Verify toolBarButton uses 3-arg setValue (no row index)
        assert.strictEqual(ui.comp('TB_PLAY_PAUSE').values.ToolbarIcon.argc, 3);
        assert.strictEqual(ui.comp('TB_PLAY_PAUSE').values.ToolbarText.argc, 3);
        assert.strictEqual(ui.comp('TB_PREV').values.ToolbarIcon.argc, 3);
        assert.strictEqual(ui.comp('TB_NEXT').values.ToolbarIcon.argc, 3);

        // Tap Send directly from playback toolbar -> stops playback and opens EXPORT_SCOPE_POPUP (2 clips exist)
        return ui.click('TB_SEND');
    }).then(function () {
        assert(stopCount >= 1);
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'EXPORT_SCOPE_POPUP');
        assert.strictEqual(ui.textMap.BTN_EXP_ALL, 'Send All (2)');
        // Choose "Send This Recording" -> opens SEND_SCREEN
        return ui.click('BTN_EXP_THIS');
    }).then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_SCREEN');
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        assert.strictEqual(ui.visibleMap.SND_PEER_0, true);
        assert.strictEqual(ui.cellsMap.SND_PEER_0.Text1stRow, 'Chyiz iPhone');
        assert(/Original \(\.ts\)/.test(ui.cellsMap.BTN_SND_FORMAT.Text2ndRow));

        // Explicitly opt in to MP4 conversion on SEND_SCREEN, then tap peer 0 -> remuxes TS to MP4 and calls sendFile
        return ui.click('BTN_SND_FORMAT').then(function () {
            assert(/MP4/.test(ui.cellsMap.BTN_SND_FORMAT.Text2ndRow));
            return ui.click('SND_PEER_0');
        });
    }).then(function () {
        assert.strictEqual(sentCalls.length, 1);
        assert.strictEqual(sentCalls[0].exists, true);
        assert(sentCalls[0].path.endsWith('.mp4'));
        assert.strictEqual(sentCalls[0].meta.title, 'DriveRecorder_2026-04-19_19-20-15_Crash.mp4');
        assert.strictEqual(sentCalls[0].meta.mimeType, 'video/mp4');

        // Emit transfer_done -> staging file must be deleted and SEND_DONE_POPUP opens
        activeMockClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'done', peerAlias: 'Chyiz iPhone' }
        });
        assert.strictEqual(fs.existsSync(sentCalls[0].path), false);
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_DONE_POPUP');

        // Click "Delete from Car" right from SEND_DONE_POPUP -> deletes clip, closes LocalSend, updates counter!
        ui.closedStates.length = 0;
        return ui.click('BTN_DONE_DELETE');
    }).then(function () {
        assert.strictEqual(fs.existsSync(c2), false);
        assert.strictEqual(fs.existsSync(c1), true);
        assert(ui.textMap.LIST_SUMMARY.indexOf('1 / 10 recordings') === 0);
        assert(closedClients >= 1);
        assert.deepStrictEqual(ui.closedStates, ['SEND_DONE_POPUP']);
        // Verify friendlySendError never leaks raw Node/OS errors and maps EDQUOT cleanly
        var leaked = uiMod.friendlySendError(new Error('EACCES: permission denied, open /tmp/secret'));
        assert.strictEqual(leaked.indexOf('EACCES'), -1);
        assert.strictEqual(leaked.indexOf('/tmp/secret'), -1);
        var quotaErr = uiMod.friendlySendError(new Error('EDQUOT: disk quota exceeded, write'));
        assert.strictEqual(quotaErr, 'Not enough temporary space on the car to prepare this video.');
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

test('ui_controller: handles missing and outdated mgu-localsend daemon cleanly via version check', function () {
    var root = makeTempDir('ds-nols-');
    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    fs.mkdirSync(c1);
    fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts'), Buffer.alloc(512));

    var ui = createFakeUi();
    var probeResp = { available: false, version: '', compatible: false };
    var clientConstructed = 0;
    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings(),
        player: null,
        localsend: {
            probeService: function (o) {
                assert.strictEqual(o.minVersion, uiMod.MIN_LOCALSEND_VERSION);
                return Promise.resolve(probeResp);
            },
            LocalSendClient: function () { clientConstructed++; }
        },
        scanOpts: { stockDir: root, keptDir: '' }
    });
    ctrl.init();
    return ctrl.onRecordingClick(0).then(function () {
        return ui.click('BTN_DET_SEND');
    }).then(function () {
        assert(/Install MGU LocalSend Service/i.test(ui.textMap.SND_STATUS));
        assert.strictEqual(ui.visibleMap.SND_PEER_0, false);
        assert.strictEqual(clientConstructed, 0);
        ctrl.closeSendSession(true);

        // Now simulate installed but older daemon version (0.2.2 < 0.2.4)
        probeResp = { available: true, version: '0.2.2', compatible: false };
        return ui.click('BTN_DET_SEND');
    }).then(function () {
        assert.strictEqual(ui.textMap.SND_STATUS, 'Update MGU LocalSend Service in MGU Store to send videos.');
        assert.strictEqual(ui.visibleMap.SND_PEER_0, false);
        assert.strictEqual(clientConstructed, 0);
        rmrf(root);
    }).catch(function (err) {
        rmrf(root);
        throw err;
    });
});

test('ui_controller: Send All uses sendMultipleFiles batch and 1-tap Delete All cleans up', function () {
    var root = makeTempDir('ds-batch-rec-');
    var tmpDir = makeTempDir('ds-batch-tmp-');
    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    var c2 = path.join(root, '19.04.2026_19_20_15_Crash');
    fs.mkdirSync(c1);
    fs.mkdirSync(c2);
    fs.writeFileSync(path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts'), buildSyntheticH264Ts());
    fs.writeFileSync(path.join(c2, '20260419_192015(40sec)_DriveRecorder_Crash_all_cameras.ts'), buildSyntheticH264Ts());

    var ui = createFakeUi();
    var batchCalls = [];
    var activeClient = null;
    function MockBatchClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockBatchClient.prototype = Object.create(EventEmitter.prototype);
    MockBatchClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockBatchClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: { active: true, discovering: true, peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }] }
        });
    };
    MockBatchClient.prototype.stopDiscovery = function () {
        return Promise.resolve({ ok: true });
    };
    MockBatchClient.prototype.sendMultipleFiles = function (peerId, files) {
        batchCalls.push({
            peerId: peerId,
            files: files.map(function (f) { return { path: f.path, title: f.title, mimeType: f.mimeType, exists: fs.existsSync(f.path) }; })
        });
        return Promise.resolve({ ok: true });
    };
    MockBatchClient.prototype.close = function () { this.connected = false; };

    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings({ remuxMp4: true }),
        player: null,
        localsend: {
            isAvailable: function () { return Promise.resolve(true); },
            LocalSendClient: MockBatchClient
        },
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });
    ctrl.init();
    assert.strictEqual(ui.visibleMap.BTN_SEND_ALL, true);
    assert.strictEqual(ui.visibleMap.BTN_SELECT_MULTI, true);

    return ui.click('BTN_SEND_ALL').then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_SCREEN');
        assert(ui.textMap.SND_CLIP_HDR.indexOf('2 recordings') === 0);
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(batchCalls.length, 1);
        assert.strictEqual(batchCalls[0].files.length, 2);
        assert.strictEqual(batchCalls[0].files[0].exists, true);
        assert.strictEqual(batchCalls[0].files[1].exists, true);
        assert.strictEqual(batchCalls[0].files[0].title, 'DriveRecorder_2026-04-19_19-20-15_Crash.mp4');
        assert.strictEqual(batchCalls[0].files[1].title, 'DriveRecorder_2025-10-03_11-52-49_Event.mp4');

        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'done', peerAlias: 'My iPhone', filesTotal: 2, filesDone: 2 }
        });
        // Both staged MP4s unlinked immediately on transfer_done
        assert.strictEqual(fs.existsSync(batchCalls[0].files[0].path), false);
        assert.strictEqual(fs.existsSync(batchCalls[0].files[1].path), false);
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_DONE_POPUP');
        assert.strictEqual(ui.textMap.DONE_POP_TITLE, '2 Videos Sent');
        assert.strictEqual(ui.textMap.BTN_DONE_DELETE, 'Delete All (2)');

        return ui.click('BTN_DONE_DELETE');
    }).then(function () {
        assert.strictEqual(fs.existsSync(c1), false);
        assert.strictEqual(fs.existsSync(c2), false);
        assert(ui.textMap.LIST_SUMMARY.indexOf('0 / 10 recordings') === 0);
        assert.strictEqual(ui.visibleMap.BTN_SEND_ALL, false);
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

test('ui_controller: multi-select picks subset, sends original .ts by default via sendMultipleFiles, deletes only sent', function () {
    var root = makeTempDir('ds-sel-rec-');
    var tmpDir = makeTempDir('ds-sel-tmp-');
    var c1 = path.join(root, '01.10.2025_10_00_00_Event');
    var c2 = path.join(root, '02.10.2025_10_00_00_Event');
    var c3 = path.join(root, '03.10.2025_10_00_00_Crash');
    [c1, c2, c3].forEach(function (d, idx) {
        fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, '2025100' + (idx + 1) + '_100000(20sec)_DriveRecorder_Event_all_cameras.ts'), buildSyntheticH264Ts());
        fs.writeFileSync(path.join(d, '2025100' + (idx + 1) + '_100000(20sec)_DriveRecorder_Event_all_cameras.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    });

    var ui = createFakeUi();
    var multiCalls = [];
    var activeClient = null;
    function MockMultiClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockMultiClient.prototype = Object.create(EventEmitter.prototype);
    MockMultiClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockMultiClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: { active: true, discovering: true, peers: [{ id: 'P1', alias: 'My Phone', deviceModel: 'iPhone' }] }
        });
    };
    MockMultiClient.prototype.stopDiscovery = function () {
        return Promise.resolve({ ok: true });
    };
    MockMultiClient.prototype.sendMultipleFiles = function (peerId, files) {
        multiCalls.push({
            peerId: peerId,
            files: files.map(function (f) { return { path: f.path, title: f.title, mimeType: f.mimeType, exists: fs.existsSync(f.path) }; })
        });
        return Promise.resolve({ ok: true });
    };
    MockMultiClient.prototype.close = function () { this.connected = false; };

    var copyCalled = 0;
    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings(), // defaults to remuxMp4: false (.ts)
        player: null,
        localsend: {
            probeService: function () { return Promise.resolve({ available: true, version: '0.2.5', compatible: true }); },
            LocalSendClient: MockMultiClient
        },
        copyFn: function () {
            copyCalled++;
            return Promise.reject(new Error('copyFn should not be called for zero-copy .ts send'));
        },
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });
    ctrl.init();

    return ui.click('BTN_SELECT_MULTI').then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SELECT_CLIPS');
        assert.strictEqual(ui.enabledMap.BTN_SEL_SEND, false);
        // Check newest (index 0 = c3) and oldest (index 2 = c1), leaving middle (c2) unchecked
        ui.comp('SEL_2').emit('focus', { focus: true, row: 0 });
        return ui.click('SEL_0');
    }).then(function () {
        return ui.click('SEL_2');
    }).then(function () {
        assert.strictEqual(ui.checkedMap.SEL_0, true);
        assert.strictEqual(ui.checkedMap.SEL_1, false);
        assert.strictEqual(ui.checkedMap.SEL_2, true);
        assert.strictEqual(ui.enabledMap.BTN_SEL_SEND, true);
        return ui.click('BTN_SEL_SEND');
    }).then(function () {
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(copyCalled, 0, 'original .ts send must be zero-copy');
        assert.strictEqual(fs.readdirSync(tmpDir).length, 0, 'zero temp files created for .ts send');
        assert.strictEqual(multiCalls.length, 1);
        assert.strictEqual(multiCalls[0].files.length, 2);
        assert.strictEqual(multiCalls[0].files[0].exists, true);
        assert.strictEqual(multiCalls[0].files[1].exists, true);
        assert(multiCalls[0].files[0].path.indexOf(root) === 0, 'must pass original recording path directly');
        assert(multiCalls[0].files[0].title.endsWith('.ts'), 'default export must be .ts');
        assert.strictEqual(multiCalls[0].files[0].mimeType, 'video/mp2t');
        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'done', peerAlias: 'My Phone', filesDone: 2, filesTotal: 2 }
        });
        // Original .ts files MUST NOT be unlinked by staging cleanup!
        assert.strictEqual(fs.existsSync(multiCalls[0].files[0].path), true, 'original .ts must survive transfer_done');
        assert.strictEqual(fs.existsSync(multiCalls[0].files[1].path), true, 'original .ts must survive transfer_done');
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_DONE_POPUP');
        assert.strictEqual(ui.textMap.BTN_DONE_DELETE, 'Delete Sent (2)');
        return ui.click('BTN_DONE_DELETE');
    }).then(function () {
        // c3 and c1 deleted, untouched middle clip c2 remains!
        assert.strictEqual(fs.existsSync(c3), false);
        assert.strictEqual(fs.existsSync(c1), false);
        assert.strictEqual(fs.existsSync(c2), true);
        assert(ui.textMap.LIST_SUMMARY.indexOf('1 / 10 recordings') === 0);
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

/* ---------------- 5. CAVLC Stuffing Trimmer & Cancel/Decline Tests ---------------- */

function TestBitWriter() {
    this.bits = [];
}
TestBitWriter.prototype.u = function (val, n) {
    for (var i = n - 1; i >= 0; i--) this.bits.push((val >>> i) & 1);
};
TestBitWriter.prototype.ue = function (v) {
    var code = v + 1;
    var len = 0;
    var tmp = code;
    while (tmp > 0) { len++; tmp >>>= 1; }
    for (var i = 0; i < len - 1; i++) this.bits.push(0);
    this.u(code, len);
};
TestBitWriter.prototype.se = function (v) {
    this.ue(v <= 0 ? -2 * v : 2 * v - 1);
};
TestBitWriter.prototype.finishNal = function (nalHeaderByte) {
    this.bits.push(1); // rbsp_stop_one_bit
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    var rbsp = [];
    for (var i = 0; i < this.bits.length; i += 8) {
        var b = 0;
        for (var j = 0; j < 8; j++) b = (b << 1) | this.bits[i + j];
        rbsp.push(b);
    }
    // Insert H.264 00 00 03 emulation prevention bytes
    var out = [nalHeaderByte];
    var zeros = 0;
    for (var k = 0; k < rbsp.length; k++) {
        var byte = rbsp[k];
        if (zeros === 2 && byte <= 3) {
            out.push(3);
            zeros = 0;
        }
        out.push(byte);
        zeros = byte === 0 ? Math.min(2, zeros + 1) : 0;
    }
    return Buffer.from(out);
};

test('h264_cavlc + ts_remux: trims BMW 0xFF TS stuffing exactly while preserving real 0xFF tail and EPB', function () {
    // 1x1 MB (16x16) Constrained Baseline CAVLC SPS + PPS
    var sw = new TestBitWriter();
    sw.u(66, 8); sw.u(0x40, 8); sw.u(30, 8); // profile=66, constraint_set1=1, level=30
    sw.ue(0); // sps_id
    sw.ue(0); // log2_max_frame_num_minus4 = 0 -> 4-bit frame_num
    sw.ue(2); // pic_order_cnt_type = 2
    sw.ue(1); // max_num_ref_frames = 1
    sw.u(0, 1); // gaps_in_frame_num_value_allowed_flag
    sw.ue(0); // pic_width_in_mbs_minus1 = 0 (1 MB)
    sw.ue(0); // pic_height_in_map_units_minus1 = 0 (1 MB)
    sw.u(1, 1); // frame_mbs_only_flag = 1
    sw.u(1, 1); // direct_8x8_inference_flag = 1
    sw.u(0, 1); // frame_cropping_flag = 0
    sw.u(0, 1); // vui_parameters_present_flag = 0
    var sps = sw.finishNal(0x67);

    var pw = new TestBitWriter();
    pw.ue(0); // pps_id
    pw.ue(0); // sps_id
    pw.u(0, 1); // entropy_coding_mode_flag = 0 (CAVLC)
    pw.u(0, 1); // bottom_field_pic_order_in_frame_present_flag
    pw.ue(0); // num_slice_groups_minus1 = 0
    pw.ue(0); // num_ref_idx_l0_default_active_minus1 = 0
    pw.ue(0); // num_ref_idx_l1_default_active_minus1 = 0
    pw.u(0, 1); // weighted_pred_flag
    pw.u(0, 2); // weighted_bipred_idc
    pw.se(0); pw.se(0); pw.se(0); // qp offsets
    pw.u(1, 1); // deblocking_filter_control_present_flag = 1
    pw.u(0, 1); // constrained_intra_pred_flag
    pw.u(0, 1); // redundant_pic_cnt_present_flag
    var pps = pw.finishNal(0x68);

    var ctx = h264Cavlc.buildTrimContext(sps, pps);
    assert(ctx, 'expected valid Baseline CAVLC trim context');

    // Slice A: Normal IDR I_16x16 slice (ends in non-0xFF) + 50 trailing 0xFF stuffing bytes
    var s1 = new TestBitWriter();
    s1.ue(0); s1.ue(7); s1.ue(0); // first_mb=0, slice_type=7(I), pps_id=0
    s1.u(0, 4); // frame_num=0
    s1.ue(0); // idr_pic_id=0
    s1.u(0, 1); s1.u(0, 1); // dec_ref_pic_marking (IDR)
    s1.se(0); // slice_qp_delta
    s1.ue(1); // disable_deblocking_filter_idc=1
    s1.ue(1); // mb_type=1 (I_16x16, cbpLuma=0, cbpChroma=0)
    s1.ue(0); // intra_chroma_pred_mode=0
    s1.se(0); // mb_qp_delta=0
    s1.u(1, 1); // Intra16x16DC coeff_token (nC=0: tc=0, t1=0 -> '1')
    var nalA = s1.finishNal(0x65);
    assert.notStrictEqual(nalA[nalA.length - 1], 0xff);
    var paddedA = Buffer.concat([nalA, Buffer.alloc(50, 0xff)]);
    assert.strictEqual(h264Cavlc.findExactSliceEnd(paddedA, 0, paddedA.length, ctx), nalA.length);

    // Slice B: Genuine 0xFF-ending P slice with I_16x16 MB (7 trailing '1' data bits + stop '1' = 0xFF!)
    var nalB = null;
    for (var qp = 0; qp < 32; qp++) {
        var s2 = new TestBitWriter();
        s2.ue(0); s2.ue(5); s2.ue(0); // first_mb=0, slice_type=5(P), pps_id=0
        s2.u(1, 4); // frame_num=1
        s2.u(0, 1); // num_ref_idx_active_override_flag=0
        s2.u(0, 1); // ref_pic_list_modification_flag_l0=0
        s2.u(0, 1); // adaptive_ref_pic_marking_mode_flag=0
        s2.se(qp);
        s2.ue(1);   // disable_deblocking_filter_idc=1
        s2.ue(0);   // mb_skip_run=0
        s2.ue(6);   // mb_type=6 (5 + 1 = I_16x16, cbpLuma=0, cbpChroma=0)
        s2.ue(0);   // intra_chroma_pred_mode=0
        s2.se(0);   // mb_qp_delta=0
        // Intra16x16DC (nC=0): tc=3, t1=3 -> code 3 (5 bits: 00011)
        s2.u(3, 5);
        // 3 trailing_ones_sign_flag = 111 (3 ones)
        s2.u(7, 3);
        // total_zeros (tc=3, tz=1) -> code 7 (3 bits: 111)
        s2.u(7, 3);
        // run_before for 2 transitions (tc - 1 = 2): both rb=0 (code 1, 1 bit) -> 10 consecutive '1' bits!
        s2.u(1, 1);
        s2.u(1, 1);
        var cand = s2.finishNal(0x41);
        if (cand[cand.length - 1] === 0xff) {
            nalB = cand;
            break;
        }
    }
    assert(nalB && nalB[nalB.length - 1] === 0xff, 'expected synthetic genuine 0xFF-ending slice');
    var paddedB = Buffer.concat([nalB, Buffer.alloc(40, 0xff)]);
    // Must trim ONLY the 40 stuffing bytes and PRESERVE the genuine final 0xFF byte!
    assert.strictEqual(h264Cavlc.findExactSliceEnd(paddedB, 0, paddedB.length, ctx), nalB.length);

    // Slice C: Valid P slice containing an I_PCM macroblock with internal 00 00 03 EPBs + 30 trailing 0xFF bytes
    var s3 = new TestBitWriter();
    s3.ue(0); s3.ue(5); s3.ue(0); // first_mb=0, slice_type=5(P), pps_id=0
    s3.u(1, 4); // frame_num=1
    s3.u(0, 1); // num_ref_idx_active_override_flag=0
    s3.u(0, 1); // ref_pic_list_modification_flag_l0=0
    s3.u(0, 1); // adaptive_ref_pic_marking_mode_flag=0
    s3.se(0);   // slice_qp_delta=0
    s3.ue(1);   // disable_deblocking_filter_idc=1
    s3.ue(0);   // mb_skip_run=0
    s3.ue(30);  // mb_type=30 (5 + 25 = I_PCM in P slice)
    while (s3.bits.length % 8 !== 0) s3.u(0, 1); // pcm_alignment_zero_bit
    for (var pcm = 0; pcm < 384; pcm++) s3.u(pcm < 10 ? 0 : 0x55, 8); // triggers multiple 00 00 03 EPBs!
    var nalC = s3.finishNal(0x41);
    assert(nalC.indexOf(Buffer.from([0, 0, 3])) >= 0, 'expected 00 00 03 EPB in nalC');
    var paddedC = Buffer.concat([nalC, Buffer.alloc(30, 0xff)]);
    assert.strictEqual(h264Cavlc.findExactSliceEnd(paddedC, 0, paddedC.length, ctx), nalC.length);

    // Full end-to-end BMW afc=1 0xFF-stuffed MPEG-TS -> MP4 remux verifying exact stsz sample sizes
    var tmpDir = makeTempDir('ds-cavlc-remux-');
    var tsPath = path.join(tmpDir, 'bmw_stuffed.ts');
    var mp4Path = path.join(tmpDir, 'clean.mp4');

    function makeBmwStuffedTsPkt(pid, pusi, cc, payload) {
        var pkt = Buffer.alloc(188, 0xff);
        pkt[0] = 0x47;
        pkt[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
        pkt[2] = pid & 0xff;
        pkt[3] = 0x10 | (cc & 0x0f); // afc=1: leaves raw 0xFF tail bytes in payload!
        payload.copy(pkt, 4, 0, Math.min(184, payload.length));
        return pkt;
    }
    var pat = Buffer.from([0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0]);
    var pmt = Buffer.from([0x00, 0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00, 0x1b, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0]);
    var pkts = [makeBmwStuffedTsPkt(0x000, true, 0, pat), makeBmwStuffedTsPkt(0x100, true, 0, pmt)];
    var sc4 = Buffer.from([0, 0, 0, 1]);
    var frameList = [
        Buffer.concat([sc4, sps, sc4, pps, sc4, nalA]),
        Buffer.concat([sc4, nalB]),
        Buffer.concat([sc4, nalC])
    ];
    var cc = 0;
    for (var fi = 0; fi < frameList.length; fi++) {
        var pesHdr = Buffer.alloc(14);
        pesHdr[0] = 0; pesHdr[1] = 0; pesHdr[2] = 1; pesHdr[3] = 0xe0;
        pesHdr[6] = 0x80; pesHdr[7] = 0x80; pesHdr[8] = 5;
        writePtsBytes(pesHdr, 9, 0x02, 90000 + fi * 6000);
        var es = Buffer.concat([pesHdr, frameList[fi]]);
        for (var p = 0; p < es.length; p += 184) {
            pkts.push(makeBmwStuffedTsPkt(0x101, p === 0, cc++, es.slice(p, Math.min(es.length, p + 184))));
        }
    }
    fs.writeFileSync(tsPath, Buffer.concat(pkts));

    return tsRemux.remuxTsToMp4(tsPath, mp4Path).then(function (res) {
        assert.strictEqual(res.frames, 3);
        var out = fs.readFileSync(mp4Path);
        var stszIdx = out.indexOf(Buffer.from('stsz'));
        assert(stszIdx > 0);
        var count = out.readUInt32BE(stszIdx + 12);
        assert.strictEqual(count, 3);
        var s0 = out.readUInt32BE(stszIdx + 16);
        var s1sz = out.readUInt32BE(stszIdx + 20);
        var s2sz = out.readUInt32BE(stszIdx + 24);
        assert.strictEqual(s0, 4 + nalA.length, 'frame 0 must match exact trimmed nalA length');
        assert.strictEqual(s1sz, 4 + nalB.length, 'frame 1 must preserve genuine 0xFF byte of nalB');
        assert.strictEqual(s2sz, 4 + nalC.length, 'frame 2 must preserve EPB bytes of nalC');
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(tmpDir);
        throw err;
    });
});

test('ui_controller: phone decline stays visible despite stale state & Cancel always resets cleanly', function () {
    var root = makeTempDir('ds-cancel-rec-');
    var tmpDir = makeTempDir('ds-cancel-tmp-');
    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    fs.mkdirSync(c1);
    fs.writeFileSync(path.join(c1, '20251003_115249(20sec)_DriveRecorder_Event_all_cameras.ts'), buildSyntheticH264Ts());
    fs.writeFileSync(path.join(c1, '20251003_115249(20sec)_DriveRecorder_Event_all_cameras.jpg'), Buffer.from([0xff, 0xd8, 0xff]));

    var ui = createFakeUi();
    var activeClient = null;
    var cancelReplyState = { activeTransfer: null };
    var cancelCalls = 0;

    function MockCancelClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockCancelClient.prototype = Object.create(EventEmitter.prototype);
    MockCancelClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockCancelClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: { active: true, discovering: true, peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }] }
        });
    };
    MockCancelClient.prototype.stopDiscovery = function () {
        return Promise.resolve({ ok: true });
    };
    MockCancelClient.prototype.sendFile = function () {
        return Promise.resolve({ ok: true });
    };
    MockCancelClient.prototype.cancelTransfer = function () {
        cancelCalls++;
        return Promise.resolve({ ok: true, state: cancelReplyState });
    };
    MockCancelClient.prototype.close = function () { this.connected = false; };

    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings({ remuxMp4: false }),
        player: null,
        localsend: {
            isAvailable: function () { return Promise.resolve(true); },
            LocalSendClient: MockCancelClient
        },
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });
    ctrl.init();

    // 1. Open Send screen and tap iPhone -> phone declines -> stale activeTransfer state must NOT overwrite decline!
    return ui.click('REC_0').then(function () {
        return ui.click('BTN_DET_SEND');
    }).then(function () {
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(ui.visibleMap.BTN_SND_CANCEL, true);
        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'error', error: 'Declined on receiving device', peerAlias: 'My iPhone' }
        });
        // Simulate an older daemon pushing a stale waiting state after transfer_done
        activeClient.emit('state', {
            active: true,
            peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }],
            activeTransfer: { direction: 'out', state: 'waiting', peerAlias: 'My iPhone', percent: 0 }
        });
        assert.strictEqual(ui.textMap.SND_STATUS, 'Transfer was declined on the receiving device.');
        assert.strictEqual(ui.visibleMap.BTN_SND_CANCEL, false);
        assert.strictEqual(ui.enabledMap.SND_PEER_0, true);

        // 2. Retry sending -> tap Cancel when daemon already has no activeTransfer -> resets cleanly!
        cancelReplyState = { active: true, peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }], activeTransfer: null };
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(ui.visibleMap.BTN_SND_CANCEL, true);
        return ui.click('BTN_SND_CANCEL');
    }).then(function () {
        assert.strictEqual(cancelCalls, 1);
        assert.strictEqual(ui.textMap.SND_STATUS, 'Transfer cancelled.');
        assert.strictEqual(ui.visibleMap.BTN_SND_CANCEL, false);
        assert.strictEqual(ui.enabledMap.SND_PEER_0, true);

        // 3. Retry sending -> tap Cancel while daemon is still aborting -> shows Cancelling... then resets on transfer_done
        cancelReplyState = {
            active: true,
            peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }],
            activeTransfer: { direction: 'out', state: 'cancelled', peerAlias: 'My iPhone', percent: 0 }
        };
        return ui.click('SND_PEER_0');
    }).then(function () {
        return ui.click('BTN_SND_CANCEL');
    }).then(function () {
        assert.strictEqual(cancelCalls, 2);
        assert.strictEqual(ui.textMap.SND_STATUS, 'Cancelling...');
        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'cancelled', peerAlias: 'My iPhone' }
        });
        assert.strictEqual(ui.textMap.SND_STATUS, 'Transfer cancelled.');
        assert.strictEqual(ui.visibleMap.BTN_SND_CANCEL, false);
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

test('ui_controller: background send continuation finishes without popup & 409 busy lockout shows friendly guidance', function () {
    var root = makeTempDir('ds-bg-rec-');
    var tmpDir = makeTempDir('ds-bg-tmp-');
    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    fs.mkdirSync(c1);
    fs.writeFileSync(path.join(c1, '20251003_115249(20sec)_DriveRecorder_Event_all_cameras.ts'), buildSyntheticH264Ts());

    var ui = createFakeUi();
    var activeClient = null;
    var stopDiscCalls = 0;
    var closedCount = 0;
    var stagedPath = '';
    var failWith409 = true;

    function MockBgClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockBgClient.prototype = Object.create(EventEmitter.prototype);
    MockBgClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockBgClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: { active: true, discovering: true, busy: false, peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }] }
        });
    };
    MockBgClient.prototype.stopDiscovery = function () {
        stopDiscCalls++;
        return Promise.resolve({ ok: true });
    };
    MockBgClient.prototype.sendFile = function (_peerId, fp) {
        if (failWith409) {
            failWith409 = false;
            var err = new Error('Another transfer is currently in progress');
            err.status = 409;
            return Promise.reject(err);
        }
        stagedPath = fp;
        return Promise.resolve({ ok: true });
    };
    MockBgClient.prototype.close = function () {
        closedCount++;
        this.connected = false;
    };

    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings({ remuxMp4: true }),
        player: null,
        localsend: {
            isAvailable: function () { return Promise.resolve(true); },
            LocalSendClient: MockBgClient
        },
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });
    ctrl.init();

    return ui.click('REC_0').then(function () {
        return ui.click('BTN_DET_SEND');
    }).then(function () {
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        // 1. 409 conflict displays friendly busy guidance and cleans up staging file
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(ui.textMap.SND_STATUS, 'Another transfer is in progress. Wait for it to finish and try again.');

        // 2. Retry succeeds -> user leaves SEND_SCREEN (e.g. switches to Navigation) while upload is in flight!
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert(stagedPath && fs.existsSync(stagedPath), 'staged file must exist during upload');
        var opensBeforeBg = ui.openStates.length;
        ui.emitVisible('SEND_SCREEN', false);

        // Discovery lease released, but client stays open and staged file remains on disk while uploading!
        assert.strictEqual(stopDiscCalls, 1);
        assert.strictEqual(closedCount, 0);
        assert.strictEqual(fs.existsSync(stagedPath), true);

        // Background transfer completes -> cleans staged file, marks clip Sent, closes client, NO popup over Navigation!
        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'done', peerAlias: 'My iPhone' }
        });
        assert.strictEqual(fs.existsSync(stagedPath), false);
        assert.strictEqual(closedCount, 1);
        assert.strictEqual(ui.openStates.length, opensBeforeBg, 'must not open SEND_DONE_POPUP while backgrounded');
        assert(/Sent/.test(ui.cellsMap.REC_0.Text2ndRow), 'recording marked Sent after background completion');
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

test('ui_controller: sweeps legacy dataDir/tmp, checks /tmp space for MP4, and sends sanitized diagnostic log', function () {
    var root = makeTempDir('ds-diag-rec-');
    var dataDir = makeTempDir('ds-diag-data-');
    var tmpDir = makeTempDir('ds-diag-tmp-');

    // Seed legacy 0.1.4 <dataDir>/tmp leftover file and app log file
    var legacyTmp = path.join(dataDir, 'tmp');
    fs.mkdirSync(legacyTmp, { recursive: true });
    fs.writeFileSync(path.join(legacyTmp, 'dashcam_sender_12300_old_0.ts.part'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(dataDir, 'dashcam_sender.log'), '2026-12-18T14:00:00Z WARN test-send-failure-marker\n', 'utf8');

    var c1 = path.join(root, '03.10.2025_11_52_49_Event');
    fs.mkdirSync(c1);
    var tsPath = path.join(c1, '20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts');
    fs.writeFileSync(tsPath, buildSyntheticH264Ts());

    var ui = createFakeUi();
    var sentLogs = [];
    var activeClient = null;
    function MockDiagClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockDiagClient.prototype = Object.create(EventEmitter.prototype);
    MockDiagClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockDiagClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: { active: true, discovering: true, peers: [{ id: 'P1', alias: 'My iPhone', deviceModel: 'iPhone' }] }
        });
    };
    MockDiagClient.prototype.stopDiscovery = function () { return Promise.resolve({ ok: true }); };
    MockDiagClient.prototype.sendFile = function (peerId, fp, meta) {
        sentLogs.push({ peerId: peerId, path: fp, meta: meta, content: fs.readFileSync(fp, 'utf8') });
        return Promise.resolve({ ok: true });
    };
    MockDiagClient.prototype.close = function () { this.connected = false; };

    var simulatedFree = 10 * 1024 * 1024; // 10 MB (< 32 MB headroom)
    var remuxCalls = 0;
    var ctrl = new uiMod.DashcamUIController({
        ui: ui,
        settings: createFakeSettings({ remuxMp4: true }),
        player: null,
        localsend: {
            probeService: function () { return Promise.resolve({ available: true, version: '0.2.5', compatible: true }); },
            LocalSendClient: MockDiagClient
        },
        getFreeBytesFn: function () { return simulatedFree; },
        remuxFn: function () { remuxCalls++; return Promise.resolve({ outputBytes: 100 }); },
        scanOpts: { stockDir: root, keptDir: '' },
        dataDir: dataDir,
        tmpDir: tmpDir
    });
    ctrl.init();

    // 1. Legacy <dataDir>/tmp cleaned up on startup
    assert.strictEqual(fs.existsSync(legacyTmp), false, 'legacy <dataDir>/tmp should be removed on startup');

    // 2. MP4 pre-flight space check refuses cleanly when /tmp free space is below headroom
    return ui.click('REC_0').then(function () {
        return ui.click('BTN_DET_SEND');
    }).then(function () {
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(remuxCalls, 0, 'must not start remux when /tmp free space is insufficient');
        assert(/Not enough temporary space/.test(ui.textMap.SND_STATUS));
        ctrl.closeSendSession(true);

        // 3. Toggle Diagnostic Logging & send diagnostic log from Settings
        return ui.click('BTN_SETTINGS');
    }).then(function () {
        assert(/Off/.test(ui.cellsMap.SET_DEBUG_LOG.Text2ndRow));
        return ui.click('SET_DEBUG_LOG');
    }).then(function () {
        assert(/On/.test(ui.cellsMap.SET_DEBUG_LOG.Text2ndRow));
        return ui.click('SET_SEND_LOG');
    }).then(function () {
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'SEND_SCREEN');
        assert.strictEqual(ui.visibleMap.BTN_SND_FORMAT, false, 'Video Format must be hidden when sending log');
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        return ui.click('SND_PEER_0');
    }).then(function () {
        assert.strictEqual(sentLogs.length, 1);
        assert.strictEqual(sentLogs[0].meta.mimeType, 'text/plain');
        assert(sentLogs[0].content.indexOf('test-send-failure-marker') >= 0);
        assert(sentLogs[0].content.indexOf('Verbose Logging: on') >= 0);

        activeClient.emit('transfer_done', {
            transfer: { direction: 'out', state: 'done', peerAlias: 'My iPhone' }
        });
        assert.strictEqual(fs.existsSync(sentLogs[0].path), false, 'temp log file must be unlinked after send');
        assert.strictEqual(fs.existsSync(tsPath), true, 'video recording must remain untouched');
        assert.strictEqual(ui.openStates[ui.openStates.length - 1], 'STATUS_POPUP', 'log send must open STATUS_POPUP, not delete prompt');
        assert.strictEqual(ui.textMap.ST_POP_TITLE, 'Diagnostic Log Sent');
        rmrf(root);
        rmrf(dataDir);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(dataDir);
        rmrf(tmpDir);
        throw err;
    });
});

/* ---------------- 6. Built Package Verification ---------------- */

test('package: built .tgz has startUpGroups [929], toolbar PNGs, native playback XML, no oap-sdk', function () {
    var repoRoot = path.resolve(__dirname, '..');
    var appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    var tgzPath = path.join(repoRoot, 'dist', 'dashcam_sender@' + appSpec.version + '.tgz');
    if (!fs.existsSync(tgzPath)) {
        cp.execFileSync('python3', [path.join(repoRoot, 'scripts', 'build_app.py'), '--omit-sdk', 'dashcam_sender'], {
            cwd: repoRoot,
            stdio: 'pipe'
        });
    }
    var listing = cp.execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' }).split(/\r?\n/);
    assert(listing.indexOf('package/package.json') >= 0, 'missing package.json');
    assert(!listing.some(function (l) { return l.indexOf('oap-sdk') >= 0; }), 'must not bundle oap-sdk');
    assert(!listing.some(function (l) { return l.indexOf('toolbar_icons.pack') >= 0; }), 'must not bundle toolbar_icons.pack');
    assert(listing.some(function (l) { return l.endsWith('/tb_send.png'); }), 'missing tb_send.png');
    assert(listing.some(function (l) { return l.endsWith('/tb_delete.png'); }), 'missing tb_delete.png');
    assert(listing.some(function (l) { return l.endsWith('/h264_cavlc.js'); }), 'missing h264_cavlc.js');

    var pkg = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/package.json'], { encoding: 'utf8' }));
    assert.strictEqual(pkg.name, 'dashcam_sender');
    assert.strictEqual(pkg.license, 'MIT');
    assert.strictEqual(pkg.mguAppStartType, 'manually');
    assert.deepStrictEqual(pkg.oapAppSettings.startUpGroups, [929]);
    assert.strictEqual(appSpec.requires && appSpec.requires['mgu-localsend'], '0.2.5');
    assert.strictEqual(appSpec.settings[0].key, 'remuxMp4');
    assert.strictEqual(appSpec.settings[0].default, false);

    var xml = cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/uiDescriptions/ID7/application.xml'], { encoding: 'utf8' });
    assert(xml.indexOf('LT_State_DriveRecorder_Playback') >= 0, 'missing native playback layout');
    assert(xml.indexOf('LT_Table_DriveRecorder_Progress') >= 0, 'missing native progress bar');
    assert(xml.indexOf('LT_PreviewTable_1Graphic') >= 0, 'missing thumbnail preview layout');

    var manifest = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/manifest.json'], { encoding: 'utf8' }));
    assert(manifest.proxies['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer']);
    assert.strictEqual(
        manifest.proxies['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer'].instances,
        'VideoWidgetFrontInterruptExclusive'
    );
    assert(manifest.proxies['org.genivi.am.commandinterface.CommandControl']);
    assert(manifest.proxies['de.bmw.infotainment.hmi.hmicontext.HMIContext'], 'missing optional HMIContext proxy');
    assert.strictEqual(manifest.proxies['de.bmw.infotainment.hmi.hmicontext.HMIContext'].instances, 'HMI_CID');
    assert(manifest.proxies['de.bmw.infotainment.hmi.hmicontext2.HMIContext2'], 'missing optional HMIContext2 proxy');

    // Verify i18n bundle assets and RHMI 1024-string budget
    assert(listing.some(function (l) { return l.endsWith('/i18n.js'); }), 'missing i18n.js in bundle');
    assert(listing.some(function (l) { return l.endsWith('/locales/zh-CN.json'); }), 'missing locales/zh-CN.json in bundle');
    assert(listing.indexOf('package/rhmiData/variantGroups/Common/texts/zh_CN.json') >= 0, 'missing zh_CN.json');
    assert(listing.indexOf('package/rhmiData/variantGroups/Common/texts/zh_yue_Hans_CN.json') >= 0, 'missing zh_yue_Hans_CN.json');

    var enStrings = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/variantGroups/Common/texts/en_GB.json'], { encoding: 'utf8' }));
    var zhStrings = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/variantGroups/Common/texts/zh_CN.json'], { encoding: 'utf8' }));
    var yueStrings = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/variantGroups/Common/texts/zh_yue_Hans_CN.json'], { encoding: 'utf8' }));
    assert(Object.keys(enStrings).length < 1024, 'RHMI string bundle must stay under 1024');
    assert.strictEqual(Object.keys(zhStrings).length, Object.keys(enStrings).length);
    assert.deepStrictEqual(yueStrings, zhStrings, 'zh_yue_Hans_CN.json must match zh_CN.json');
    assert.strictEqual(zhStrings.SID_DASHCAM_SENDER_MAIN_TITLE, '行车记录仪快传');
    assert.strictEqual(zhStrings.SID_DASHCAM_SENDER_PLAYBACK_SPEEDLOCK, '仅在驻车时可播放视频。');
    assert.strictEqual(zhStrings.SID_DASHCAM_SENDER_SETTINGS_TITLE, '设置');
});

/* ---------------- 7. Localization (i18n) & UTF-8 Safety Tests ---------------- */

test('i18n: language resolution priority (HMIContext > HMIContext2 > --currentLanguage > en) and manual override', function () {
    // CLI parser handles both space-separated and equals-separated forms
    var cliZh = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'zh_CN']);
    assert(cliZh && cliZh.valid && cliZh.appLang === 'zh-CN' && cliZh.source === 'CLI');
    var cliYue = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage=zh_yue_Hans_CN']);
    assert(cliYue && cliYue.valid && cliYue.appLang === 'zh-CN' && cliYue.source === 'CLI');
    var cliEn = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'en_US']);
    assert(cliEn && cliEn.valid && cliEn.appLang === 'en');
    var cliTw = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'zh_TW']);
    assert(cliTw && cliTw.valid && cliTw.appLang === 'en');

    // BMW numeric & enum decoding
    assert.strictEqual(i18n.parseHmiLanguage(11).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage(26).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage({ name: 'CHINESISCH_SIMPLE' }).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage({ value: 26 }).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage(0).valid, false);
    assert.strictEqual(i18n.parseHmiLanguage(255).valid, false);
    assert.strictEqual(i18n.parseHmiLanguage('SIGNAL_UNGUELTIG').valid, false);

    // Priority: valid HMIContext > valid HMIContext2 > valid CLI > en
    var hmiEn = Object.assign({ source: 'HMIContext' }, i18n.parseHmiLanguage('ENGLISCH__US'));
    var hmiInvalid = Object.assign({ source: 'HMIContext' }, i18n.parseHmiLanguage('SIGNAL_UNGUELTIG'));
    var hmi2Zh = Object.assign({ source: 'HMIContext2' }, i18n.parseHmiLanguage('CHINESISCH_SIMPLE'));

    assert.strictEqual(i18n.resolveLanguage('auto', i18n.chooseDetectedLanguage({ cli: cliZh })), 'zh-CN');
    assert.strictEqual(i18n.resolveLanguage('auto', i18n.chooseDetectedLanguage({ hmicontext: hmiInvalid, cli: cliZh })), 'zh-CN');
    assert.strictEqual(i18n.resolveLanguage('auto', i18n.chooseDetectedLanguage({ hmicontext: hmiInvalid, hmicontext2: hmi2Zh, cli: cliEn })), 'zh-CN');
    assert.strictEqual(i18n.resolveLanguage('auto', i18n.chooseDetectedLanguage({ hmicontext: hmiEn, hmicontext2: hmi2Zh, cli: cliZh })), 'en');
    assert.strictEqual(i18n.resolveLanguage('auto', null), 'en');

    // Manual override beats all auto-detected sources
    assert.strictEqual(i18n.resolveLanguage('zh-CN', hmiEn), 'zh-CN');
    assert.strictEqual(i18n.resolveLanguage('en', hmi2Zh), 'en');
    assert.strictEqual(i18n.resolveLanguage('en', cliZh), 'en');
});

test('i18n: zh-CN locale catalog covers every static RHMI string and every runtime tr() key', function () {
    var repoRoot = path.resolve(__dirname, '..');
    var appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    var tgzPath = path.join(repoRoot, 'dist', 'dashcam_sender@' + appSpec.version + '.tgz');
    var enStrings = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/variantGroups/Common/texts/en_GB.json'], { encoding: 'utf8' }));
    var cat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'zh-CN.json'), 'utf8'));

    // Every static non-empty RHMI string (except 00:00 timer placeholders) must exist in rhmi map
    var missingRhmi = [];
    Object.keys(enStrings).forEach(function (sid) {
        if (sid.indexOf('SID_CN_DYNAMIC_') === 0) return;
        var val = enStrings[sid];
        if (!val || val === '00:00') return;
        if (!Object.prototype.hasOwnProperty.call(cat.rhmi, val)) {
            missingRhmi.push(sid + '=' + JSON.stringify(val));
        }
    });
    assert.deepStrictEqual(missingRhmi, [], 'Missing zh-CN rhmi entries: ' + missingRhmi.join(', '));

    // Every tr() / _t() / _setSendStatus() key in ui_controller.js must exist in runtime map
    var uiSrc = fs.readFileSync(path.join(APP_DIR, 'ui_controller.js'), 'utf8');
    var keyRe = /(?:_t|_setSendStatus|i18n\.tr\([^,]+,)\s*\(?\s*'([a-z0-9_.]+)'/gi;
    var m;
    var missingRuntime = [];
    while ((m = keyRe.exec(uiSrc)) !== null) {
        var k = m[1];
        if (k.slice(-1) === '.') continue; // dynamic prefix like 'peer.type.'
        if (!Object.prototype.hasOwnProperty.call(cat.runtime, k)) {
            missingRuntime.push(k);
        }
    }
    assert.deepStrictEqual(missingRuntime, [], 'Missing zh-CN runtime keys: ' + missingRuntime.join(', '));
});

test('i18n: live switching via SETTINGS & HMIContext, UTF-8 StringId safety, and HmiText slot budget < 128', function () {
    var root = makeTempDir('ds-i18n-rec-');
    var tmpDir = makeTempDir('ds-i18n-tmp-');
    for (var ci = 1; ci <= 10; ci++) {
        var day = (ci < 10 ? '0' : '') + ci;
        var kind = ci % 2 === 0 ? 'Crash' : 'Event';
        var dir = path.join(root, day + '.10.2025_14_30_00_' + kind);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, '202510' + day + '_143000(20sec)_DriveRecorder_' + kind + '_front.ts'), buildSyntheticH264Ts());
        fs.writeFileSync(path.join(dir, '202510' + day + '_143000(20sec)_DriveRecorder_' + kind + '_rear.ts'), buildSyntheticH264Ts());
        fs.writeFileSync(path.join(dir, '202510' + day + '_143000(20sec)_DriveRecorder_' + kind + '_front.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    }

    var repoRoot = path.resolve(__dirname, '..');
    var appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    var tgzPath = path.join(repoRoot, 'dist', 'dashcam_sender@' + appSpec.version + '.tgz');
    var enStrings = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/rhmiData/variantGroups/Common/texts/en_GB.json'], { encoding: 'utf8' }));

    // Strict UTF-8 RHMI mock backed by real HmiText: fails immediately if ANY non-ASCII is written as raw 'Text'!
    var hmiText = new hmiTextMod.HmiText();
    var bundleStrings = Object.assign({}, enStrings);
    var bundlePatches = 0;
    var rawAsciiViolations = [];
    var comps = Object.create(null);
    var clickHandlers = Object.create(null);
    var bundle = {
        setStrings: function (map) {
            bundlePatches++;
            Object.keys(map || {}).forEach(function (k) { bundleStrings[k] = map[k]; });
            return Promise.resolve();
        }
    };
    function getStrictComp(name) {
        if (!comps[name]) {
            var ee = new EventEmitter();
            ee.values = Object.create(null);
            ee.id = Object.keys(comps).length + 1;
            ee.getId = function () { return ee.id; };
            ee.getStringBundle = function () { return bundle; };
            if (name === 'SETTINGS_TITLE') {
                ee._uiDescription = { rows: [{ Text: { value: 'SID_DASHCAM_SENDER_SETTINGS_TITLE', type: 'StringId' } }] };
            } else if (name === 'MAIN_TITLE') {
                ee._uiDescription = { rows: [{ Text: { value: 'SID_DASHCAM_SENDER_MAIN_TITLE', type: 'StringId' } }] };
            }
            ee.setValue = function (a, b, c, d) {
                var cell, val, type, argc = arguments.length;
                if (argc === 3) { cell = a; val = b; type = c; }
                else { cell = b; val = c; type = d; }
                if (type === 'Text' && /[^\x20-\x7e]/.test(String(val))) {
                    rawAsciiViolations.push(name + '.' + cell + '=' + val);
                }
                ee.values[cell] = { argc: argc, val: val, type: type };
                return Promise.resolve();
            };
            comps[name] = ee;
        }
        return comps[name];
    }
    function readResolvedText(name, cell) {
        var entry = getStrictComp(name).values[cell || 'Text'];
        if (!entry) return '';
        return entry.type === 'StringId' ? (bundleStrings[entry.val] || '') : String(entry.val);
    }

    var strictUi = {
        rhmi: {
            getResourceBundle: function () { return { getResourceHandle: function () { return null; }, createResourceHandles: function () { return Promise.resolve([]); } }; },
            update: function () { return Promise.resolve(); }
        },
        comp: getStrictComp,
        text: function (name, text, row, cell) {
            return hmiText.set(getStrictComp(name), name, row || 0, cell || 'Text', text);
        },
        cells: function (name, row, obj) {
            var c = getStrictComp(name);
            return Promise.all(Object.keys(obj).map(function (k) {
                return hmiText.set(c, name, row, k, obj[k]);
            }));
        },
        visible: function () { return Promise.resolve(); },
        enabled: function () { return Promise.resolve(); },
        checked: function () { return Promise.resolve(); },
        onClick: function (name, fn) { clickHandlers[name] = fn; },
        onVisible: function () {},
        open: function () { return Promise.resolve(); },
        close: function () { return Promise.resolve(); },
        click: function (name) { return Promise.resolve(clickHandlers[name]()); }
    };

    var activeClient = null;
    function MockI18nClient() {
        EventEmitter.call(this);
        this.connected = false;
        activeClient = this;
    }
    MockI18nClient.prototype = Object.create(EventEmitter.prototype);
    MockI18nClient.prototype.start = function () {
        var self = this;
        this.connected = true;
        setImmediate(function () { self.emit('connected'); });
    };
    MockI18nClient.prototype.startDiscovery = function () {
        return Promise.resolve({
            ok: true,
            state: {
                active: true,
                peers: [
                    { id: 'P1', alias: '小明 iPhone', deviceModel: 'iPhone', trusted: true },
                    { id: 'P2', alias: 'iPad', deviceType: 'tablet' },
                    { id: 'P3', alias: 'MacBook', deviceType: 'desktop' },
                    { id: 'P4', alias: 'Android', deviceType: 'mobile' },
                    { id: 'P5', alias: 'Browser', deviceType: 'web' }
                ]
            }
        });
    };
    MockI18nClient.prototype.stopDiscovery = function () { return Promise.resolve({ ok: true }); };
    MockI18nClient.prototype.close = function () { this.connected = false; };

    var settings = createFakeSettings({ language: 'auto' });
    var fakePlayer = new EventEmitter();
    fakePlayer.playerState = 'PLAYER_STATE_PLAY';
    fakePlayer.play = function () { return Promise.resolve(true); };
    fakePlayer.stop = function () { return Promise.resolve(); };

    var ctrl = new uiMod.DashcamUIController({
        ui: strictUi,
        settings: settings,
        player: fakePlayer,
        localsend: {
            probeService: function () { return Promise.resolve({ available: true, version: '0.2.5', compatible: true }); },
            LocalSendClient: MockI18nClient
        },
        cliLanguage: i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'en_US']),
        baseSidStrings: enStrings,
        scanOpts: { stockDir: root, keptDir: '' },
        tmpDir: tmpDir
    });
    ctrl.init();

    // Starts in English (CLI en_US); wait a microtask for async HmiText StringBundle writes
    assert.strictEqual(ctrl.getActiveLang(), 'en');
    return new Promise(function (r) { setTimeout(r, 15); }).then(function () {
        assert(readResolvedText('LIST_SUMMARY').indexOf('10 / 10 recordings') === 0);

        // Live HMIContext reports Simplified Chinese -> immediately switches without restart!
        ctrl.setDetectedLanguage('hmicontext', 'CHINESISCH_SIMPLE');
        return new Promise(function (r) { setTimeout(r, 20); });
    }).then(function () {
        assert.strictEqual(ctrl.getActiveLang(), 'zh-CN');
        assert.strictEqual(bundleStrings.SID_DASHCAM_SENDER_MAIN_TITLE, '行车记录仪快传');
        assert.strictEqual(bundleStrings.SID_DASHCAM_SENDER_SETTINGS_TITLE, '设置');
        assert.strictEqual(getStrictComp('SETTINGS_TITLE').values.Text.type, 'StringId');
        assert(readResolvedText('LIST_SUMMARY').indexOf('10 / 10 段录像') === 0);
        assert(/2025年10月10日 · 14:30/.test(readResolvedText('REC_0', 'Text1stRow')));
        assert(/碰撞录制 · 20秒/.test(readResolvedText('REC_0', 'Text2ndRow')));

        // Cycle Language setting in SETTINGS: auto -> en -> zh-CN -> auto
        return strictUi.click('BTN_SETTINGS');
    }).then(function () {
        assert.strictEqual(readResolvedText('SET_LANGUAGE', 'Text1stRow'), '语言');
        assert.strictEqual(readResolvedText('SET_LANGUAGE', 'Text2ndRow'), '自动（跟随车机）');
        return strictUi.click('SET_LANGUAGE'); // auto -> en
    }).then(function () {
        assert.strictEqual(settings.get('language'), 'en');
        assert.strictEqual(ctrl.getActiveLang(), 'en');
        assert.strictEqual(bundleStrings.SID_DASHCAM_SENDER_SETTINGS_TITLE, 'Settings');
        assert.strictEqual(readResolvedText('SET_LANGUAGE', 'Text2ndRow'), 'English');
        return strictUi.click('SET_LANGUAGE'); // en -> zh-CN
    }).then(function () {
        assert.strictEqual(settings.get('language'), 'zh-CN');
        assert.strictEqual(ctrl.getActiveLang(), 'zh-CN');
        assert.strictEqual(bundleStrings.SID_DASHCAM_SENDER_SETTINGS_TITLE, '设置');
        assert.strictEqual(readResolvedText('SET_LANGUAGE', 'Text2ndRow'), '简体中文');

        // Exercise EVERY screen and popup in zh-CN to measure worst-case HmiText slot usage & UTF-8 safety
        return strictUi.click('SET_ABOUT');
    }).then(function () {
        assert(/行车记录仪快传/.test(readResolvedText('ABT_BODY')));
        return strictUi.click('BTN_SELECT_MULTI');
    }).then(function () {
        assert(/已选 0 \/ 10 段/.test(readResolvedText('SEL_SUMMARY')));
        return strictUi.click('SEL_0');
    }).then(function () {
        return strictUi.click('BTN_SEL_DELETE');
    }).then(function () {
        assert.strictEqual(readResolvedText('DELBAT_POP_TITLE'), '删除录像？');
        return ctrl.onRecordingClick(0);
    }).then(function () {
        assert(/前摄像头/.test(readResolvedText('DET_META')));
        assert.strictEqual(readResolvedText('BTN_DET_PLAY', 'Text1stRow'), '播放视频');
        assert.strictEqual(readResolvedText('BTN_DET_CAM', 'Text1stRow'), '摄像头视角');
        return strictUi.click('BTN_DET_PLAY');
    }).then(function () {
        // Verify TB_PLAY_PAUSE uses 3-arg StringId (NEVER raw 'Text' for Chinese '暂停'!)
        var pp = getStrictComp('TB_PLAY_PAUSE').values.ToolbarText;
        assert.strictEqual(pp.argc, 3, 'TB_PLAY_PAUSE ToolbarText must use 3-arg setValue');
        assert.strictEqual(pp.type, 'StringId', 'Non-ASCII TB_PLAY_PAUSE ToolbarText must use StringId');
        assert.strictEqual(readResolvedText('TB_PLAY_PAUSE', 'ToolbarText'), '暂停');
        return strictUi.click('TB_SEND');
    }).then(function () {
        assert.strictEqual(readResolvedText('EXP_POP_TITLE'), '发送录像');
        return strictUi.click('BTN_EXP_THIS');
    }).then(function () {
        return new Promise(function (r) { setTimeout(r, 30); });
    }).then(function () {
        assert.strictEqual(readResolvedText('SND_PEER_0', 'Text1stRow'), '小明 iPhone');
        assert.strictEqual(readResolvedText('SND_PEER_0', 'Text2ndRow'), 'iPhone · 已信任');
        assert.strictEqual(readResolvedText('SND_PEER_1', 'Text2ndRow'), '平板');
        assert.strictEqual(readResolvedText('SND_PEER_2', 'Text2ndRow'), '电脑');
        assert.strictEqual(readResolvedText('SND_PEER_3', 'Text2ndRow'), '手机');
        assert.strictEqual(readResolvedText('SND_PEER_4', 'Text2ndRow'), '网页端');
        // Verify Chinese friendlySendError
        assert.strictEqual(uiMod.friendlySendError(new Error('Declined'), 'zh-CN'), '接收设备拒绝了本次传输。');
        assert.strictEqual(uiMod.friendlySendError(new Error('EDQUOT'), 'zh-CN'), '车机临时空间不足，无法处理此视频。');

        ctrl.promptDeleteCurrent('detail');
        ctrl.promptDeleteAll();
        ctrl._lastSentClips = [ctrl.scan.items[0]];
        ctrl._lastSentPeerAlias = '小明 iPhone';
        ctrl.openSendDonePopup();
        ctrl.showStatusPopup('提示', '测试内容');

        assert.deepStrictEqual(rawAsciiViolations, [], 'Raw non-ASCII Text writes detected: ' + rawAsciiViolations.join(', '));
        assert(hmiText.slots.size < 128, 'HmiText dynamic slot budget exceeded: ' + hmiText.slots.size + '/128');
        assert(bundlePatches >= 3, 'Expected StringBundle.setStrings patches on live language switches');
        ctrl.closeSendSession(true);
        rmrf(root);
        rmrf(tmpDir);
    }).catch(function (err) {
        rmrf(root);
        rmrf(tmpDir);
        throw err;
    });
});

/* ---------------- Runner ---------------- */

function runNext(idx) {
    if (idx >= queue.length) {
        console.log('\nPassed: ' + passed + ', Failed: ' + failed);
        process.exit(failed > 0 ? 1 : 0);
        return;
    }
    var item = queue[idx];
    Promise.resolve().then(function () {
        return item.fn();
    }).then(function () {
        passed++;
        console.log('  PASS  ' + item.name);
        runNext(idx + 1);
    }).catch(function (err) {
        failed++;
        console.error('  FAIL  ' + item.name);
        console.error('        ' + (err && err.stack || err));
        runNext(idx + 1);
    });
}

runNext(0);
