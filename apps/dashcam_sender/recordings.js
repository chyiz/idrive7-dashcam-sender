'use strict';
/**
 * recordings.js - BMW Drive Recorder clip scanner, metadata parser, and safe file manager.
 *
 * Scans BMW's Drive Recorder storage (/mnt/share/ent/driverecorder or /var/opt/hdshare/ent/driverecorder)
 * and optionally detects kept clips from Woody's Clip Keeper (/var/opt/hdshare/ent/woody-dashcam).
 *
 * Privacy: Metadata.json contains VIN and GPS coordinates; this module reads ONLY duration and
 * optional max speed, and never exposes VIN or location data to the UI or logs.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var fs = require('fs');
var path = require('path');

var STOCK_MAX_RECORDINGS = 10;
var STOCK_QUOTA_BYTES = 1024 * 1024 * 1024; // ~1 GB stock Drive Recorder writer quota

var DEFAULT_STOCK_DIRS = [
    '/mnt/share/ent/driverecorder',
    '/var/opt/hdshare/ent/driverecorder',
    '/var/opt/public/driverecorder'
];

var DEFAULT_KEPT_DIR = '/var/opt/hdshare/ent/woody-dashcam';

var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n) {
    return (n < 10 ? '0' : '') + n;
}

function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function formatDuration(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return pad2(m) + ':' + pad2(r);
}

/**
 * Parse BMW Drive Recorder folder name:
 *   "03.10.2025_11_52_49_Event" or "19.04.2026_19_20_15_Crash"
 * Also supports ISO-like names "2025-10-03_11-52-49_Event".
 */
function parseFolderName(name) {
    var m = /^(\d{2})\.(\d{2})\.(\d{4})_(\d{2})_(\d{2})_(\d{2})_(Event|Crash)$/i.exec(name);
    if (m) {
        var day = parseInt(m[1], 10);
        var month = parseInt(m[2], 10);
        var year = parseInt(m[3], 10);
        var hour = parseInt(m[4], 10);
        var min = parseInt(m[5], 10);
        var sec = parseInt(m[6], 10);
        var kind = m[7].toLowerCase() === 'crash' ? 'Crash' : 'Event';
        return {
            year: year,
            month: month,
            day: day,
            hour: hour,
            min: min,
            sec: sec,
            kind: kind,
            timestampMs: Date.UTC(year, month - 1, day, hour, min, sec)
        };
    }
    var m2 = /^(\d{4})-(\d{2})-(\d{2})[_ ](\d{2})[._-](\d{2})[._-](\d{2})(?:_(Event|Crash))?$/i.exec(name);
    if (m2) {
        var y2 = parseInt(m2[1], 10);
        var mo2 = parseInt(m2[2], 10);
        var d2 = parseInt(m2[3], 10);
        var h2 = parseInt(m2[4], 10);
        var mi2 = parseInt(m2[5], 10);
        var s2 = parseInt(m2[6], 10);
        var k2 = (m2[7] || 'Event').toLowerCase() === 'crash' ? 'Crash' : 'Event';
        return {
            year: y2,
            month: mo2,
            day: d2,
            hour: h2,
            min: mi2,
            sec: s2,
            kind: k2,
            timestampMs: Date.UTC(y2, mo2 - 1, d2, h2, mi2, s2)
        };
    }
    return null;
}

function formatDisplayDateTime(parsed, fallbackMs, lang) {
    var year, month, day, hour, min;
    if (parsed) {
        year = parsed.year;
        month = parsed.month;
        day = parsed.day;
        hour = parsed.hour;
        min = parsed.min;
    } else {
        var d = new Date(fallbackMs || 0);
        year = d.getFullYear();
        month = d.getMonth() + 1;
        day = d.getDate();
        hour = d.getHours();
        min = d.getMinutes();
    }
    if (lang === 'zh-CN') {
        return year + '年' + month + '月' + day + '日 · ' + pad2(hour) + ':' + pad2(min);
    }
    var mon = MONTHS[Math.max(0, Math.min(11, month - 1))] || String(month);
    var ampm = hour >= 12 ? 'PM' : 'AM';
    var h12 = hour % 12;
    if (h12 === 0) h12 = 12;
    return mon + ' ' + day + ', ' + year + ' · ' + h12 + ':' + pad2(min) + ' ' + ampm;
}

function formatExportStamp(parsed, fallbackMs) {
    if (parsed) {
        return parsed.year + '-' + pad2(parsed.month) + '-' + pad2(parsed.day) + '_' +
            pad2(parsed.hour) + '-' + pad2(parsed.min) + '-' + pad2(parsed.sec);
    }
    var d = new Date(fallbackMs || Date.now());
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + '_' +
        pad2(d.getUTCHours()) + '-' + pad2(d.getUTCMinutes()) + '-' + pad2(d.getUTCSeconds());
}

/**
 * Extract duration in seconds and camera label from BMW .ts filenames such as:
 *   "20251003_115250(20sec)_DriveRecorder_Event_all_cameras.ts"
 *   "20251003_115250(40sec)_DriveRecorder_Crash_front.ts"
 */
function parseVideoFilename(fileName) {
    var dur = 0;
    var dm = /\((\d+)\s*sec\)/i.exec(fileName);
    if (dm) dur = parseInt(dm[1], 10) || 0;

    var lower = fileName.toLowerCase();
    var camera = 'Video';
    var priority = 5;
    if (/all[_-]?cameras|mosaic|mosaik/.test(lower)) {
        camera = 'All Cameras';
        priority = 0;
    } else if (/front[_-]?rear|front[_-]?back/.test(lower)) {
        camera = 'Front & Rear';
        priority = 1;
    } else if (/[_-]front\b/.test(lower)) {
        camera = 'Front Camera';
        priority = 2;
    } else if (/[_-](rear|back)\b/.test(lower)) {
        camera = 'Rear Camera';
        priority = 3;
    } else if (/[_-]left\b/.test(lower)) {
        camera = 'Left Camera';
        priority = 4;
    } else if (/[_-]right\b/.test(lower)) {
        camera = 'Right Camera';
        priority = 4;
    }

    return {
        durationSec: dur,
        cameraLabel: camera,
        priority: priority
    };
}

/**
 * Safely parse Metadata.json for duration and max speed only.
 * Never reads or returns VIN, latitude, or longitude.
 */
function parseMetadataSummary(metaPath) {
    var out = { durationSec: 0, maxKmh: null };
    if (!metaPath) return out;
    try {
        var st = fs.statSync(metaPath);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) return out;
        var raw = fs.readFileSync(metaPath, 'utf8');
        var doc = JSON.parse(raw);
        var top = Array.isArray(doc) ? doc[0] : doc;
        var entries = top && typeof top === 'object' ? top.entries : null;
        if (!Array.isArray(entries) || entries.length === 0) return out;

        function parseStamp(e) {
            if (!e || typeof e.date !== 'string' || typeof e.time !== 'string') return NaN;
            var d = /^\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s*$/.exec(e.date);
            var t = /^\s*(\d{1,2}):(\d{1,2}):(\d{1,2})\s*$/.exec(e.time);
            if (!d || !t) return NaN;
            return Date.UTC(
                parseInt(d[3], 10),
                parseInt(d[2], 10) - 1,
                parseInt(d[1], 10),
                parseInt(t[1], 10),
                parseInt(t[2], 10),
                parseInt(t[3], 10)
            );
        }

        var first = parseStamp(entries[0]);
        var last = parseStamp(entries[entries.length - 1]);
        if (!isNaN(first) && !isNaN(last) && last >= first) {
            var span = Math.round((last - first) / 1000) + 1;
            if (span > 0 && span <= 600) out.durationSec = span;
        }

        var maxV = -1;
        for (var i = 0; i < entries.length; i++) {
            var v = entries[i] && entries[i].velocity;
            var n = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v) : NaN);
            if (isFinite(n) && n >= 0 && n <= 400 && n > maxV) {
                maxV = n;
            }
        }
        if (maxV >= 0) out.maxKmh = Math.round(maxV);
    } catch (e) {
        // Ignore malformed or unreadable metadata; video still works without it.
    }
    return out;
}

function resolveStockDir(opts) {
    if (opts && opts.stockDir) return opts.stockDir;
    if (process.env.MGU_DRIVERECORDER_DIR) return process.env.MGU_DRIVERECORDER_DIR;
    for (var i = 0; i < DEFAULT_STOCK_DIRS.length; i++) {
        try {
            if (fs.existsSync(DEFAULT_STOCK_DIRS[i]) && fs.statSync(DEFAULT_STOCK_DIRS[i]).isDirectory()) {
                return DEFAULT_STOCK_DIRS[i];
            }
        } catch (e) {}
    }
    return DEFAULT_STOCK_DIRS[0];
}

function resolveKeptDir(opts) {
    if (opts && opts.keptDir !== undefined) return opts.keptDir;
    if (process.env.MGU_DASHKEEP_DIR) return process.env.MGU_DASHKEEP_DIR;
    return DEFAULT_KEPT_DIR;
}

function scanDirectory(rootDir, sourceKind, canDelete) {
    var results = [];
    if (!rootDir) return results;
    var entries;
    try {
        entries = fs.readdirSync(rootDir);
    } catch (e) {
        return results;
    }

    for (var i = 0; i < entries.length; i++) {
        var name = entries[i];
        if (!name || name.charAt(0) === '.') continue;
        var dirPath = path.join(rootDir, name);
        var dirStat;
        try {
            dirStat = fs.statSync(dirPath);
        } catch (e) {
            continue;
        }
        if (!dirStat.isDirectory()) continue;

        var files;
        try {
            files = fs.readdirSync(dirPath);
        } catch (e) {
            continue;
        }

        var videos = [];
        var thumbs = [];
        var metaPath = '';
        var folderBytes = 0;
        var latestMtime = dirStat.mtime ? dirStat.mtime.getTime() : 0;

        for (var j = 0; j < files.length; j++) {
            var f = files[j];
            var fp = path.join(dirPath, f);
            var fst;
            try {
                fst = fs.statSync(fp);
            } catch (e) {
                continue;
            }
            if (!fst.isFile()) continue;
            folderBytes += fst.size;
            var mt = fst.mtime ? fst.mtime.getTime() : 0;
            if (mt > latestMtime) latestMtime = mt;

            if (/\.ts$/i.test(f)) {
                var vinfo = parseVideoFilename(f);
                videos.push({
                    fileName: f,
                    filePath: fp,
                    thumbPath: '',
                    sizeBytes: fst.size,
                    durationSec: vinfo.durationSec,
                    cameraLabel: vinfo.cameraLabel,
                    priority: vinfo.priority
                });
            } else if (/\.jpe?g$/i.test(f)) {
                thumbs.push({ fileName: f, filePath: fp });
            } else if (/\.json$/i.test(f) && !metaPath) {
                metaPath = fp;
            }
        }

        if (videos.length === 0) continue;

        // Sort videos so all_cameras / primary view comes first.
        videos.sort(function (a, b) {
            if (a.priority !== b.priority) return a.priority - b.priority;
            return a.fileName < b.fileName ? -1 : (a.fileName > b.fileName ? 1 : 0);
        });

        // Match each video to its same-stem .jpg thumbnail (fallback to first .jpg in folder).
        for (var k = 0; k < videos.length; k++) {
            var stem = videos[k].fileName.replace(/\.ts$/i, '').toLowerCase();
            var matchedThumb = '';
            for (var t = 0; t < thumbs.length; t++) {
                var tStem = thumbs[t].fileName.replace(/\.jpe?g$/i, '').toLowerCase();
                if (tStem === stem) {
                    matchedThumb = thumbs[t].filePath;
                    break;
                }
            }
            if (!matchedThumb && thumbs.length > 0) {
                matchedThumb = thumbs[0].filePath;
            }
            videos[k].thumbPath = matchedThumb;
        }

        var parsed = parseFolderName(name);
        var meta = parseMetadataSummary(metaPath);
        var durationSec = videos[0].durationSec || meta.durationSec || 0;
        for (var d = 0; d < videos.length; d++) {
            if (!videos[d].durationSec && durationSec) {
                videos[d].durationSec = durationSec;
            }
        }

        var sortMs = parsed ? parsed.timestampMs : latestMtime;
        var kind = parsed ? parsed.kind : (/crash/i.test(name) ? 'Crash' : 'Event');
        var displayTitle = formatDisplayDateTime(parsed, latestMtime);
        var exportStamp = formatExportStamp(parsed, latestMtime);

        results.push({
            id: sourceKind + ':' + name,
            folderName: name,
            dirPath: dirPath,
            rootDir: rootDir,
            source: sourceKind, // 'stock' | 'kept'
            canDelete: !!canDelete,
            kind: kind,         // 'Event' | 'Crash'
            kindLabel: kind === 'Crash' ? 'Automatic Crash' : 'Manual Event',
            timestampMs: sortMs,
            parsedTime: parsed,
            fallbackMs: latestMtime,
            displayTitle: displayTitle,
            exportStamp: exportStamp,
            durationSec: durationSec,
            maxKmh: meta.maxKmh,
            totalBytes: folderBytes,
            thumbPath: videos[0].thumbPath || '',
            metaPath: metaPath,
            videos: videos
        });
    }

    // Newest first.
    results.sort(function (a, b) {
        if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
        return a.folderName < b.folderName ? 1 : (a.folderName > b.folderName ? -1 : 0);
    });

    return results;
}

/**
 * Build a clean phone-friendly export filename (no spaces, clear date/time & camera).
 */
function buildExportFileName(rec, videoIdx, asMp4) {
    var vid = rec.videos[videoIdx || 0] || rec.videos[0];
    var camTag = '';
    if (vid && rec.videos.length > 1) {
        camTag = '_' + vid.cameraLabel.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    }
    var ext = asMp4 ? '.mp4' : '.ts';
    return 'DriveRecorder_' + rec.exportStamp + '_' + rec.kind + camTag + ext;
}

/**
 * Scan BMW Drive Recorder (and optional Woody kept clips) and compute storage totals.
 */
function scanRecordings(opts) {
    opts = opts || {};
    var stockDir = resolveStockDir(opts);
    var keptDir = resolveKeptDir(opts);
    var includeKept = !!opts.includeKept;

    var stockExists = false;
    try {
        stockExists = fs.existsSync(stockDir) && fs.statSync(stockDir).isDirectory();
    } catch (e) {}

    var keptExists = false;
    if (keptDir) {
        try {
            keptExists = fs.existsSync(keptDir) && fs.statSync(keptDir).isDirectory();
        } catch (e) {}
    }

    var stock = scanDirectory(stockDir, 'stock', true);
    var kept = keptExists ? scanDirectory(keptDir, 'kept', false) : [];

    var stockBytes = 0;
    for (var i = 0; i < stock.length; i++) stockBytes += stock[i].totalBytes;
    var keptBytes = 0;
    for (var k = 0; k < kept.length; k++) keptBytes += kept[k].totalBytes;

    var items;
    if (includeKept && kept.length > 0) {
        var seen = Object.create(null);
        items = [];
        for (var s = 0; s < stock.length; s++) {
            seen[stock[s].folderName] = true;
            items.push(stock[s]);
        }
        for (var j = 0; j < kept.length; j++) {
            if (!seen[kept[j].folderName]) {
                items.push(kept[j]);
            }
        }
        items.sort(function (a, b) { return b.timestampMs - a.timestampMs; });
    } else {
        items = stock;
    }

    return {
        stockDir: stockDir,
        stockExists: stockExists,
        stockCount: stock.length,
        stockMax: STOCK_MAX_RECORDINGS,
        stockBytes: stockBytes,
        stockQuotaBytes: STOCK_QUOTA_BYTES,
        keptDir: keptDir,
        keptAvailable: keptExists && kept.length > 0,
        keptCount: kept.length,
        keptBytes: keptBytes,
        items: items
    };
}

function pathWithinDir(candidate, dir) {
    var rel = path.relative(dir, candidate);
    if (!rel || rel === '.' || rel === '..') return false;
    if (rel.indexOf('..' + path.sep) === 0 || path.isAbsolute(rel)) return false;
    return true;
}

/**
 * Safely delete a single stock Drive Recorder recording folder.
 * Refuses to delete anything outside the resolved Drive Recorder root directory.
 */
function deleteRecording(rec, opts) {
    if (!rec || !rec.dirPath) {
        return { ok: false, code: 'EINVAL', message: 'No recording selected.' };
    }
    if (!rec.canDelete) {
        return {
            ok: false,
            code: 'READONLY',
            message: 'Kept archive recordings are read-only here.'
        };
    }

    var stockDir = resolveStockDir(opts);
    var realRoot;
    var realTarget;
    try {
        realRoot = fs.realpathSync(stockDir);
        realTarget = fs.realpathSync(rec.dirPath);
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            return { ok: true, alreadyGone: true };
        }
        return { ok: false, code: (e && e.code) || 'ERR', message: 'Could not locate recording folder.' };
    }

    if (!pathWithinDir(realTarget, realRoot)) {
        return { ok: false, code: 'EPERM', message: 'This item cannot be deleted.' };
    }

    try {
        var entries = fs.readdirSync(realTarget);
        for (var i = 0; i < entries.length; i++) {
            var fp = path.join(realTarget, entries[i]);
            var st = fs.lstatSync(fp);
            if (st.isDirectory()) {
                return { ok: false, code: 'EISDIR', message: 'This recording could not be removed safely.' };
            }
            fs.unlinkSync(fp);
        }
        fs.rmdirSync(realTarget);
        return { ok: true };
    } catch (e) {
        var code = (e && e.code) || 'ERR';
        if (code === 'EACCES' || code === 'EPERM') {
            return {
                ok: false,
                code: code,
                message: 'Permission denied. Restart iDrive after installing, or delete in BMW Drive Recorder.'
            };
        }
        return {
            ok: false,
            code: code,
            message: 'Could not delete recording. Please try again.'
        };
    }
}

/**
 * Delete all deletable stock recordings. Returns { deleted, failed, firstError }.
 */
function deleteAllRecordings(list, opts) {
    var deleted = 0;
    var failed = 0;
    var firstError = '';
    var firstErrorCode = '';
    for (var i = 0; i < list.length; i++) {
        if (!list[i].canDelete) continue;
        var res = deleteRecording(list[i], opts);
        if (res.ok) {
            deleted++;
        } else {
            failed++;
            if (!firstError) {
                firstError = res.message;
                firstErrorCode = res.code || '';
            }
        }
    }
    return { deleted: deleted, failed: failed, firstError: firstError, firstErrorCode: firstErrorCode };
}

module.exports = {
    STOCK_MAX_RECORDINGS: STOCK_MAX_RECORDINGS,
    STOCK_QUOTA_BYTES: STOCK_QUOTA_BYTES,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    formatDisplayDateTime: formatDisplayDateTime,
    parseFolderName: parseFolderName,
    parseVideoFilename: parseVideoFilename,
    parseMetadataSummary: parseMetadataSummary,
    buildExportFileName: buildExportFileName,
    resolveStockDir: resolveStockDir,
    scanRecordings: scanRecordings,
    deleteRecording: deleteRecording,
    deleteAllRecordings: deleteAllRecordings
};
