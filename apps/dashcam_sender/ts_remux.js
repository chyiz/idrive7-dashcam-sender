'use strict';
/**
 * ts_remux.js - Streaming, low-memory MPEG-TS (H.264) to faststart MP4 remuxer for Node 8.16.2.
 *
 * BMW Drive Recorder writes MPEG-TS (.ts) files containing a single H.264 video stream (no audio).
 * iPhones (Photos app), browsers, and many Android players do not play .ts natively.
 *
 * This module losslessly rewraps H.264 NAL units into a standard faststart MP4 (ftyp + moov + mdat)
 * with ZERO re-encoding and minimal RAM (< 6 MB even for 90+ MB 40-second clips) by streaming in
 * two sequential passes over the input file with setImmediate yields so BMW RHMI never stalls.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var fs = require('fs');
var h264Cavlc = require('./h264_cavlc');

var TS_PACKET = 188;
var TS_SYNC = 0x47;
var CLOCK = 90000;
var PTS_WRAP = 8589934592; // 2^33
var READ_CHUNK_PACKETS = 1365; // 1365 * 188 = 256,620 bytes (~256 KB)
var READ_BUF_BYTES = READ_CHUNK_PACKETS * TS_PACKET;
var WRITE_FLUSH_BYTES = 512 * 1024;
var MAX_FRAMES = 200000;
var MAX_FRAME_BYTES = 8 * 1024 * 1024;
var MAX_CHUNK_SAMPLES = 15;          // ~1 second chunks (matches Apple AVAssetWriter)
var MAX_CHUNK_BYTES = 1024 * 1024;   // ~1 MB max chunk (matches ffmpeg & CoreMedia)
var MP4_EPOCH_OFFSET = 2082844800;   // seconds from 1904-01-01 to 1970-01-01

function payloadBounds(buf, off) {
    var afc = (buf[off + 3] >> 4) & 3;
    var start = off + 4;
    if (afc === 0 || afc === 2) return null;
    if (afc === 3) {
        start += 1 + buf[off + 4];
    }
    if (start >= off + TS_PACKET) return null;
    return [start, off + TS_PACKET];
}

function readPts33(buf, off) {
    return (buf[off] & 0x0e) * 536870912 +
        (((buf[off + 1] << 8) | buf[off + 2]) >> 1) * 32768 +
        (((buf[off + 3] << 8) | buf[off + 4]) >> 1);
}

/**
 * Find initial TS sync offset and H.264 video elementary stream PID from PAT/PMT.
 */
function probeTsFile(fd, fileSize) {
    var probeLen = Math.min(fileSize, 4 * 1024 * 1024);
    var buf = Buffer.allocUnsafe(Math.min(probeLen, READ_BUF_BYTES));
    var readBytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (readBytes < TS_PACKET * 3) {
        return { ok: false, error: 'Video file is too small or incomplete.' };
    }

    var start = -1;
    var syncLimit = Math.min(readBytes - TS_PACKET * 2, TS_PACKET * 4);
    for (var i = 0; i < syncLimit; i++) {
        if (buf[i] === TS_SYNC && buf[i + TS_PACKET] === TS_SYNC && buf[i + TS_PACKET * 2] === TS_SYNC) {
            start = i;
            break;
        }
    }
    if (start < 0) {
        return { ok: false, error: 'Not a valid MPEG-TS video stream.' };
    }

    var pmtPid = -1;
    var videoPid = -1;
    var filePos = start;

    while (filePos < probeLen && videoPid < 0) {
        var n = fs.readSync(fd, buf, 0, buf.length, filePos);
        if (n < TS_PACKET) break;
        var limit = n - (n % TS_PACKET);
        for (var p = 0; p < limit; p += TS_PACKET) {
            if (buf[p] !== TS_SYNC) continue;
            if (!(buf[p + 1] & 0x40)) continue; // PSI tables start with PUSI
            var pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2];
            if (pid !== 0 && pid !== pmtPid) continue;
            var pl = payloadBounds(buf, p);
            if (!pl) continue;
            var s = pl[0] + 1 + buf[pl[0]]; // pointer_field
            if (s + 12 > pl[1]) continue;
            var secLen = ((buf[s + 1] & 0x0f) << 8) | buf[s + 2];
            var secEnd = Math.min(pl[1], s + 3 + secLen - 4);
            if (pid === 0 && buf[s] === 0x00 && pmtPid < 0) {
                for (var idx = s + 8; idx + 4 <= secEnd; idx += 4) {
                    var prog = (buf[idx] << 8) | buf[idx + 1];
                    if (prog !== 0) {
                        pmtPid = ((buf[idx + 2] & 0x1f) << 8) | buf[idx + 3];
                        break;
                    }
                }
            } else if (pid === pmtPid && buf[s] === 0x02) {
                var progInfoLen = ((buf[s + 10] & 0x0f) << 8) | buf[s + 11];
                var cur = s + 12 + progInfoLen;
                while (cur + 5 <= secEnd) {
                    var streamType = buf[cur];
                    var elemPid = ((buf[cur + 1] & 0x1f) << 8) | buf[cur + 2];
                    var esInfoLen = ((buf[cur + 3] & 0x0f) << 8) | buf[cur + 4];
                    if (streamType === 0x1b) {
                        videoPid = elemPid;
                        break;
                    }
                    cur += 5 + esInfoLen;
                }
            }
        }
        filePos += limit;
    }

    if (videoPid < 0) {
        return { ok: false, error: 'No H.264 video stream found in file.' };
    }
    return { ok: true, start: start, videoPid: videoPid };
}

/**
 * Split an Annex-B byte buffer into NAL unit [start, end) ranges (excluding start codes and
 * trailing zero padding before the next 4-byte start code).
 */
function splitAnnexBNals(buf) {
    var out = [];
    var from = -1;
    var n = buf.length;
    for (var i = 0; i + 2 < n; i++) {
        if (buf[i] !== 0 || buf[i + 1] !== 0 || buf[i + 2] !== 1) continue;
        if (from >= 0) {
            var e = i;
            while (e > from && buf[e - 1] === 0) e--;
            if (e > from) out.push([from, e]);
        }
        from = i + 3;
        i += 2;
    }
    if (from >= 0 && from < n) {
        var end = n;
        while (end > from && buf[end - 1] === 0) end--;
        if (end > from) out.push([from, end]);
    }
    return out;
}

function BitReader(arr) {
    this.d = arr;
    this.at = 0;
}
BitReader.prototype.bit = function () {
    var v = this.at < this.d.length * 8 ? (this.d[this.at >> 3] >> (7 - (this.at & 7))) & 1 : 0;
    this.at++;
    return v;
};
BitReader.prototype.bits = function (n) {
    var v = 0;
    for (var i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
};
BitReader.prototype.ue = function () {
    var z = 0;
    while (z < 32 && this.bit() === 0) z++;
    return z >= 32 ? 0 : Math.pow(2, z) - 1 + this.bits(z);
};
BitReader.prototype.se = function () {
    var v = this.ue();
    return (v & 1) ? (v + 1) / 2 : -v / 2;
};

/**
 * Parse video width & height from an H.264 SPS NAL unit (ISO/IEC 14496-10).
 */
function parseSpsDimensions(sps) {
    var raw = [];
    for (var i = 0; i < sps.length; i++) {
        if (i >= 2 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue;
        raw.push(sps[i]);
    }
    var r = new BitReader(raw);
    r.bits(8); // nal header
    var profile = r.bits(8);
    var chroma = 1;
    r.bits(16); // constraint flags + level_idc
    r.ue();     // seq_parameter_set_id

    var highProfiles = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
    var bitDepthLuma = 0;
    var bitDepthChroma = 0;
    if (highProfiles.indexOf(profile) >= 0) {
        chroma = r.ue();
        if (chroma === 3) r.bit(); // separate_colour_plane_flag
        bitDepthLuma = r.ue();     // bit_depth_luma_minus8
        bitDepthChroma = r.ue();   // bit_depth_chroma_minus8
        r.bit(); // qpprime_y_zero_transform_bypass_flag
        if (r.bit()) { // seq_scaling_matrix_present_flag
            var count = chroma !== 3 ? 8 : 12;
            for (var s = 0; s < count; s++) {
                if (!r.bit()) continue;
                var last = 8;
                var next = 8;
                var sz = s < 6 ? 16 : 64;
                for (var j = 0; j < sz; j++) {
                    if (next !== 0) next = (last + r.se() + 256) % 256;
                    last = next === 0 ? last : next;
                }
            }
        }
    }

    r.ue(); // log2_max_frame_num_minus4
    var poc = r.ue();
    if (poc === 0) {
        r.ue();
    } else if (poc === 1) {
        r.bit();
        r.se();
        r.se();
        var numRef = r.ue();
        for (var k = 0; k < numRef && k < 256; k++) r.se();
    }
    r.ue();  // max_num_ref_frames
    r.bit(); // gaps_in_frame_num_value_allowed_flag
    var wMbs = r.ue() + 1;
    var hUnits = r.ue() + 1;
    var frameOnly = r.bit();
    if (!frameOnly) r.bit(); // mb_adaptive_frame_field_flag
    r.bit(); // direct_8x8_inference_flag

    var cl = 0, cr = 0, ct = 0, cb = 0;
    if (r.bit()) {
        cl = r.ue();
        cr = r.ue();
        ct = r.ue();
        cb = r.ue();
    }
    var ux = (chroma === 0 || chroma === 3) ? 1 : 2;
    var uy = (chroma === 1 ? 2 : 1) * (2 - frameOnly);
    return {
        w: wMbs * 16 - ux * (cl + cr),
        h: (2 - frameOnly) * hUnits * 16 - uy * (ct + cb),
        profile: profile,
        chroma: chroma,
        bitDepthLuma: bitDepthLuma,
        bitDepthChroma: bitDepthChroma
    };
}

/**
 * Stream a TS file chunk-by-chunk, invoking onAccessUnit(auBuf, pts, dts) for every complete
 * PES video access unit. Yields via setImmediate between chunks to keep the event loop smooth.
 */
function streamAccessUnits(fd, fileSize, startOffset, videoPid, opts, onAccessUnit) {
    return new Promise(function (resolve, reject) {
        var readBuf = Buffer.allocUnsafe(READ_BUF_BYTES);
        var pos = startOffset;
        var carry = null;
        var curChunks = null;
        var curBytes = 0;
        var curPts = -1;
        var curDts = -1;
        var aborted = false;

        function flushCurrent() {
            if (!curChunks || curBytes === 0) {
                curChunks = null;
                curBytes = 0;
                return;
            }
            var full = curChunks.length === 1 ? curChunks[0] : Buffer.concat(curChunks, curBytes);
            curChunks = null;
            curBytes = 0;
            onAccessUnit(full, curPts, curDts);
        }

        function step() {
            if (aborted) return;
            if (opts && typeof opts.shouldCancel === 'function' && opts.shouldCancel()) {
                aborted = true;
                reject(new Error('Cancelled'));
                return;
            }
            if (pos >= fileSize) {
                try {
                    flushCurrent();
                    resolve();
                } catch (err) {
                    reject(err);
                }
                return;
            }

            var toRead = Math.min(readBuf.length, fileSize - pos);
            var n;
            try {
                n = fs.readSync(fd, readBuf, 0, toRead, pos);
            } catch (err) {
                reject(err);
                return;
            }
            if (n <= 0) {
                try {
                    flushCurrent();
                    resolve();
                } catch (err) {
                    reject(err);
                }
                return;
            }
            pos += n;

            var workBuf;
            var workLen;
            if (carry && carry.length > 0) {
                workBuf = Buffer.concat([carry, readBuf.slice(0, n)], carry.length + n);
                workLen = workBuf.length;
                carry = null;
            } else {
                workBuf = readBuf;
                workLen = n;
            }

            var p = 0;
            try {
                while (p + TS_PACKET <= workLen) {
                    if (workBuf[p] !== TS_SYNC) {
                        var found = -1;
                        var searchMax = Math.min(workLen - TS_PACKET, p + TS_PACKET * 4);
                        for (var q = p + 1; q < searchMax; q++) {
                            if (workBuf[q] === TS_SYNC && workBuf[q + TS_PACKET] === TS_SYNC) {
                                found = q;
                                break;
                            }
                        }
                        if (found < 0) {
                            p = workLen;
                            break;
                        }
                        p = found;
                        continue;
                    }

                    var pid = ((workBuf[p + 1] & 0x1f) << 8) | workBuf[p + 2];
                    if (pid === videoPid) {
                        if (workBuf[p + 3] & 0xc0) {
                            throw new Error('Encrypted video stream is not supported.');
                        }
                        var pl = payloadBounds(workBuf, p);
                        if (pl) {
                            var at = pl[0];
                            var end = pl[1];
                            if (workBuf[p + 1] & 0x40) {
                                flushCurrent();
                                if (at + 9 <= end && workBuf[at] === 0 && workBuf[at + 1] === 0 && workBuf[at + 2] === 1) {
                                    var flags = workBuf[at + 7];
                                    var hlen = workBuf[at + 8];
                                    var pts = -1;
                                    var dts = -1;
                                    if ((flags & 0x80) && at + 14 <= end) pts = readPts33(workBuf, at + 9);
                                    if ((flags & 0x40) && at + 19 <= end) dts = readPts33(workBuf, at + 14);
                                    curPts = pts;
                                    curDts = dts < 0 ? pts : dts;
                                    curChunks = [];
                                    curBytes = 0;
                                    at += 9 + hlen;
                                } else {
                                    curChunks = null;
                                    curBytes = 0;
                                }
                            }
                            if (curChunks && at < end) {
                                var sliceLen = end - at;
                                if (curBytes + sliceLen <= MAX_FRAME_BYTES) {
                                    var copy = Buffer.allocUnsafe(sliceLen);
                                    workBuf.copy(copy, 0, at, end);
                                    curChunks.push(copy);
                                    curBytes += sliceLen;
                                }
                            }
                        }
                    }
                    p += TS_PACKET;
                }
            } catch (err) {
                reject(err);
                return;
            }

            if (p < workLen) {
                carry = Buffer.allocUnsafe(workLen - p);
                workBuf.copy(carry, 0, p, workLen);
            }

            if (opts && typeof opts.onFraction === 'function' && fileSize > 0) {
                opts.onFraction(Math.min(1, pos / fileSize));
            }
            setImmediate(step);
        }

        setImmediate(step);
    });
}

function u32(n) {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}
function u16(n) {
    return [(n >> 8) & 255, n & 255];
}
function zeros(n) {
    var a = [];
    for (var i = 0; i < n; i++) a.push(0);
    return a;
}
function chars(s) {
    var a = [];
    for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 255);
    return a;
}

function makeBox(type) {
    var parts = Array.prototype.slice.call(arguments, 1);
    var total = 8;
    var i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = Buffer.allocUnsafe(total);
    out.writeUInt32BE(total >>> 0, 0);
    out.write(type, 4, 4, 'ascii');
    var at = 8;
    for (i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (Buffer.isBuffer(part)) {
            part.copy(out, at);
        } else {
            for (var j = 0; j < part.length; j++) out[at + j] = part[j];
        }
        at += part.length;
    }
    return out;
}

var UNITY_MATRIX = [].concat(
    u32(0x10000), u32(0), u32(0),
    u32(0), u32(0x10000), u32(0),
    u32(0), u32(0), u32(0x40000000)
);

function toMp4EpochSec(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return 0;
    var sec = Math.floor(ms / 1000) + MP4_EPOCH_OFFSET;
    if (sec < 0 || sec > 0xffffffff) return 0;
    return sec >>> 0;
}

function addUniqueParamSet(list, buf, maxCount) {
    if (!buf || buf.length === 0) return;
    for (var i = 0; i < list.length; i++) {
        if (list[i].equals(buf)) return;
    }
    if (list.length < maxCount) {
        list.push(Buffer.from(buf));
    }
}

function buildChunkTables(sizes, mdatOffset) {
    var chunkCounts = [];
    var chunkOffsets = [];
    var curOff = mdatOffset;
    var chunkSamples = 0;
    var chunkBytes = 0;
    var chunkStartOff = curOff;

    for (var i = 0; i < sizes.length; i++) {
        var sz = sizes[i];
        if (chunkSamples > 0 && (chunkSamples >= MAX_CHUNK_SAMPLES || chunkBytes + sz > MAX_CHUNK_BYTES)) {
            chunkCounts.push(chunkSamples);
            chunkOffsets.push(chunkStartOff);
            chunkSamples = 0;
            chunkBytes = 0;
            chunkStartOff = curOff;
        }
        chunkSamples++;
        chunkBytes += sz;
        curOff += sz;
    }
    if (chunkSamples > 0) {
        chunkCounts.push(chunkSamples);
        chunkOffsets.push(chunkStartOff);
    }

    // Run-length encode stsc (only emit a new entry when samples_per_chunk changes).
    var stscEntries = [];
    var prevSpc = -1;
    for (var c = 0; c < chunkCounts.length; c++) {
        if (chunkCounts[c] !== prevSpc) {
            stscEntries.push([c + 1, chunkCounts[c], 1]);
            prevSpc = chunkCounts[c];
        }
    }

    var stsc = Buffer.allocUnsafe(8 + stscEntries.length * 12);
    stsc.writeUInt32BE(0, 0);
    stsc.writeUInt32BE(stscEntries.length >>> 0, 4);
    for (var e = 0; e < stscEntries.length; e++) {
        stsc.writeUInt32BE(stscEntries[e][0] >>> 0, 8 + e * 12);
        stsc.writeUInt32BE(stscEntries[e][1] >>> 0, 12 + e * 12);
        stsc.writeUInt32BE(stscEntries[e][2] >>> 0, 16 + e * 12);
    }

    var stco = Buffer.allocUnsafe(8 + chunkOffsets.length * 4);
    stco.writeUInt32BE(0, 0);
    stco.writeUInt32BE(chunkOffsets.length >>> 0, 4);
    for (var k = 0; k < chunkOffsets.length; k++) {
        stco.writeUInt32BE(chunkOffsets[k] >>> 0, 8 + k * 4);
    }

    return {
        stsc: makeBox('stsc', stsc),
        stco: makeBox('stco', stco)
    };
}

function buildAvcC(info) {
    var spsList = (info.spsList && info.spsList.length) ? info.spsList : [info.sps];
    var ppsList = (info.ppsList && info.ppsList.length) ? info.ppsList : [info.pps];
    var sps0 = spsList[0];
    var parts = [
        [1, sps0[1], sps0[2], sps0[3], 0xff, (0xe0 | (spsList.length & 0x1f))]
    ];
    for (var i = 0; i < spsList.length; i++) {
        parts.push(u16(spsList[i].length), spsList[i]);
    }
    parts.push([ppsList.length & 0xff]);
    for (var j = 0; j < ppsList.length; j++) {
        parts.push(u16(ppsList[j].length), ppsList[j]);
    }
    // ISO/IEC 14496-15 §5.3.3.1.2: High-profile streams require chroma/bitdepth extension bytes
    // for strict Apple VideoToolbox / iOS AVPlayer decoding.
    var profile = sps0[1];
    if (profile !== 66 && profile !== 77 && profile !== 88) {
        var chroma = (info.chroma !== undefined ? info.chroma : 1) & 3;
        var luma = (info.bitDepthLuma || 0) & 7;
        var chDepth = (info.bitDepthChroma || 0) & 7;
        parts.push([0xfc | chroma, 0xf8 | luma, 0xf8 | chDepth, 0x00]);
    }
    return makeBox.apply(null, ['avcC'].concat(parts));
}

function buildMoov(info, mdatOffset) {
    var n = info.sizes.length;
    var i;
    var epochSec = info.creationSec || 0;

    // Run-length encoded decoding time-to-sample (stts)
    var runs = [];
    for (i = 0; i < n; i++) {
        if (runs.length && runs[runs.length - 1][1] === info.durs[i]) {
            runs[runs.length - 1][0]++;
        } else {
            runs.push([1, info.durs[i]]);
        }
    }
    var stts = Buffer.allocUnsafe(8 + runs.length * 8);
    stts.writeUInt32BE(0, 0);
    stts.writeUInt32BE(runs.length, 4);
    for (i = 0; i < runs.length; i++) {
        stts.writeUInt32BE(runs[i][0] >>> 0, 8 + i * 8);
        stts.writeUInt32BE(runs[i][1] >>> 0, 12 + i * 8);
    }

    var stsz = Buffer.allocUnsafe(12 + n * 4);
    stsz.writeUInt32BE(0, 0);
    stsz.writeUInt32BE(0, 4);
    stsz.writeUInt32BE(n >>> 0, 8);
    var maxSampleSize = 0;
    var totalSampleBytes = 0;
    for (i = 0; i < n; i++) {
        var ssz = info.sizes[i];
        if (ssz > maxSampleSize) maxSampleSize = ssz;
        totalSampleBytes += ssz;
        stsz.writeUInt32BE(ssz >>> 0, 12 + i * 4);
    }

    var tables = [makeBox('stts', stts)];

    if (info.shifts) {
        var ctts = Buffer.allocUnsafe(8 + n * 8);
        ctts.writeUInt32BE(0, 0);
        ctts.writeUInt32BE(n >>> 0, 4);
        for (i = 0; i < n; i++) {
            ctts.writeUInt32BE(1, 8 + i * 8);
            ctts.writeUInt32BE(info.shifts[i] >>> 0, 12 + i * 8);
        }
        tables.push(makeBox('ctts', ctts));
    }

    if (info.keys.length > 0 && info.keys.length < n) {
        var stss = Buffer.allocUnsafe(8 + info.keys.length * 4);
        stss.writeUInt32BE(0, 0);
        stss.writeUInt32BE(info.keys.length >>> 0, 4);
        for (i = 0; i < info.keys.length; i++) {
            stss.writeUInt32BE((info.keys[i] + 1) >>> 0, 8 + i * 4);
        }
        tables.push(makeBox('stss', stss));
    }

    var chunks = buildChunkTables(info.sizes, mdatOffset);
    tables.push(
        chunks.stsc,
        makeBox('stsz', stsz),
        chunks.stco
    );

    var avcC = buildAvcC(info);
    var pasp = makeBox('pasp', [].concat(u32(1), u32(1)));
    var durSec = info.totalDur > 0 ? (info.totalDur / CLOCK) : 1;
    var avgBitrate = Math.min(0xffffffff, Math.max(1, Math.round((totalSampleBytes * 8) / durSec)));
    var maxBitrate = Math.min(0xffffffff, Math.max(avgBitrate, Math.round(avgBitrate * 1.5)));
    var btrt = makeBox('btrt', [].concat(u32(maxSampleSize), u32(maxBitrate), u32(avgBitrate)));

    var avc1 = makeBox(
        'avc1',
        [].concat(
            zeros(6), u16(1), zeros(16),
            u16(info.w), u16(info.h),
            u32(0x480000), u32(0x480000),
            zeros(4), u16(1), zeros(32),
            u16(0x18), [255, 255]
        ),
        avcC,
        pasp,
        btrt
    );

    var stbl = makeBox.apply(null, ['stbl', makeBox('stsd', [].concat(u32(0), u32(1)), avc1)].concat(tables));
    var minf = makeBox(
        'minf',
        makeBox('vmhd', [].concat(u32(1), zeros(8))),
        makeBox('dinf', makeBox('dref', [].concat(u32(0), u32(1)), makeBox('url ', u32(1)))),
        stbl
    );
    var mdia = makeBox(
        'mdia',
        makeBox('mdhd', [].concat(u32(0), u32(epochSec), u32(epochSec), u32(CLOCK), u32(info.totalDur), [0x55, 0xc4, 0, 0])),
        makeBox('hdlr', [].concat(u32(0), u32(0), chars('vide'), zeros(12), chars('VideoHandler'), [0])),
        minf
    );
    var firstMediaTime = (info.shifts && info.shifts.length > 0) ? (info.shifts[0] >>> 0) : 0;
    var edts = makeBox(
        'edts',
        makeBox('elst', [].concat(
            u32(0), u32(1),
            u32(info.totalDur), u32(firstMediaTime), u32(0x00010000)
        ))
    );
    var tkhd = makeBox(
        'tkhd',
        [].concat(
            u32(3), u32(epochSec), u32(epochSec), u32(1), u32(0), u32(info.totalDur),
            zeros(8), u16(0), u16(0), u16(0), u16(0),
            UNITY_MATRIX, u32(info.w * 65536), u32(info.h * 65536)
        )
    );
    var mvhd = makeBox(
        'mvhd',
        [].concat(
            u32(0), u32(epochSec), u32(epochSec), u32(CLOCK), u32(info.totalDur),
            u32(0x10000), u16(0x100), zeros(10), UNITY_MATRIX, zeros(24), u32(2)
        )
    );
    return makeBox('moov', mvhd, makeBox('trak', tkhd, edts, mdia));
}

function filterFrameNals(auBuf, state, cachedLens) {
    var list = splitAnnexBNals(auBuf);
    var keep = [];
    var sampleSize = 0;
    var isKey = false;
    var hasVcl = false;
    var paramsChanged = false;

    for (var i = 0; i < list.length; i++) {
        var s = list[i][0];
        var e = list[i][1];
        var nalType = auBuf[s] & 0x1f;
        if (nalType === 7) {
            var spsBuf = auBuf.slice(s, e);
            if (!state.sps || !state.sps.equals(spsBuf)) {
                state.sps = Buffer.from(spsBuf);
                paramsChanged = true;
            }
            if (state.spsList) addUniqueParamSet(state.spsList, spsBuf, 31);
            continue;
        }
        if (nalType === 8) {
            var ppsBuf = auBuf.slice(s, e);
            if (!state.pps || !state.pps.equals(ppsBuf)) {
                state.pps = Buffer.from(ppsBuf);
                paramsChanged = true;
            }
            if (state.ppsList) addUniqueParamSet(state.ppsList, ppsBuf, 255);
            continue;
        }
        // Keep strictly coded picture slice VCL NALs (1..5). Dropping SEI (6), AUD (9),
        // EOSeq (10), EOS (11), filler (12), and reserved types prevents strict iOS
        // VideoToolbox hardware decoders from rejecting non-standard encoder metadata.
        if (nalType === 5) {
            isKey = true;
            hasVcl = true;
            keep.push([s, e]);
        } else if (nalType >= 1 && nalType <= 4) {
            hasVcl = true;
            keep.push([s, e]);
        }
    }

    if (paramsChanged && state.enableTrim && state.sps && state.pps) {
        state.trimCtx = h264Cavlc.buildTrimContext(state.sps, state.pps);
    }

    var applyCache = !!(cachedLens && (!state.requireKeyFirst || isKey));
    var shouldTrim = !!(state.enableTrim && state.trimCtx && (!state.requireKeyFirst || isKey));
    for (var k = 0; k < keep.length; k++) {
        var ks = keep[k][0];
        var ke = keep[k][1];
        if (applyCache && k < cachedLens.length && cachedLens[k] > 0 && ks + cachedLens[k] <= ke) {
            ke = ks + cachedLens[k];
            keep[k][1] = ke;
        } else if (shouldTrim && auBuf[ke - 1] === 0xff) {
            ke = h264Cavlc.findExactSliceEnd(auBuf, ks, ke, state.trimCtx);
            keep[k][1] = ke;
        }
        sampleSize += 4 + (ke - ks);
    }

    return { keep: keep, sampleSize: sampleSize, isKey: isKey, hasVcl: hasVcl };
}

function tsDelta(next, prev) {
    if (next < 0 || prev < 0) return -1;
    var diff = next - prev;
    if (diff < -PTS_WRAP / 2) diff += PTS_WRAP;
    return diff;
}

function hex2(n) {
    return (n < 16 ? '0' : '') + n.toString(16);
}

/**
 * Losslessly remux an H.264 MPEG-TS file on disk into a faststart MP4 file on disk.
 *
 * opts: { onProgress(pct 0..100), shouldCancel() -> bool }
 * Resolves to { frames, durationSec, width, height, codec, outputBytes }.
 */
function remuxTsToMp4(srcPath, destPath, opts) {
    opts = opts || {};
    var partPath = destPath + '.part';
    var inFd = -1;
    var outFd = -1;

    function cleanup(removePart) {
        if (inFd >= 0) {
            try { fs.closeSync(inFd); } catch (e) {}
            inFd = -1;
        }
        if (outFd >= 0) {
            try { fs.closeSync(outFd); } catch (e) {}
            outFd = -1;
        }
        if (removePart) {
            try { fs.unlinkSync(partPath); } catch (e) {}
        }
    }

    var fileSize;
    var probe;
    try {
        var st = fs.statSync(srcPath);
        if (!st.isFile()) return Promise.reject(new Error('Source video file not found.'));
        fileSize = st.size;
        inFd = fs.openSync(srcPath, 'r');
        probe = probeTsFile(inFd, fileSize);
        if (!probe.ok) {
            cleanup(false);
            return Promise.reject(new Error(probe.error));
        }
    } catch (err) {
        cleanup(false);
        return Promise.reject(err);
    }

    // Pass 1: index frame sizes, timestamps, keyframes, exact trimmed slice lengths, and SPS/PPS (< 5 MB RAM).
    var p1State = {
        sps: null,
        pps: null,
        spsList: [],
        ppsList: [],
        enableTrim: true,
        requireKeyFirst: true,
        trimCtx: null
    };
    var sizes = [];
    var frameNalLens = [];
    var ptsList = [];
    var dtsList = [];
    var keys = [];
    var totalMdatBytes = 0;

    function reportPct(pct) {
        if (typeof opts.onProgress === 'function') {
            opts.onProgress(Math.max(0, Math.min(100, Math.round(pct))));
        }
    }

    reportPct(1);

    return streamAccessUnits(inFd, fileSize, probe.start, probe.videoPid, {
        shouldCancel: opts.shouldCancel,
        onFraction: function (frac) { reportPct(1 + frac * 44); }
    }, function (auBuf, pts, dts) {
        if (sizes.length >= MAX_FRAMES) {
            throw new Error('Video has too many frames.');
        }
        var f = filterFrameNals(auBuf, p1State, null);
        if (!f.hasVcl || f.sampleSize === 0) return;
        if (!p1State.sps || !p1State.pps) return;
        if (sizes.length === 0 && !f.isKey) return; // start cleanly on IDR keyframe

        p1State.requireKeyFirst = false;
        var idx = sizes.length;
        sizes.push(f.sampleSize);
        var nalLens = new Array(f.keep.length);
        for (var nl = 0; nl < f.keep.length; nl++) {
            nalLens[nl] = f.keep[nl][1] - f.keep[nl][0];
        }
        frameNalLens.push(nalLens);
        ptsList.push(pts);
        dtsList.push(dts);
        if (f.isKey) keys.push(idx);
        totalMdatBytes += f.sampleSize;
    }).then(function () {
        if (sizes.length === 0) {
            throw new Error('No decodable H.264 video frames found.');
        }
        if (!p1State.sps || p1State.sps.length < 4 || !p1State.pps) {
            throw new Error('Missing H.264 stream parameters.');
        }
        var dim = parseSpsDimensions(p1State.sps);
        if (!(dim.w >= 16 && dim.w <= 8192 && dim.h >= 16 && dim.h <= 8192)) {
            throw new Error('Unsupported video dimensions.');
        }

        // Compute sample durations and optional composition time offsets (B-frame reordering).
        var n = sizes.length;
        var durs = [];
        var totalDur = 0;
        var usual = 6000; // 15 fps fallback (90000 / 15)
        var i;
        for (i = 0; i < n - 1; i++) {
            var gap = tsDelta(dtsList[i + 1], dtsList[i]);
            if (gap <= 0 || gap > CLOCK * 10) {
                gap = usual;
            } else {
                usual = gap;
            }
            durs.push(gap);
            totalDur += gap;
        }
        durs.push(usual);
        totalDur += usual;

        var shifts = null;
        var minShift = 0;
        for (i = 0; i < n; i++) {
            if (ptsList[i] >= 0 && dtsList[i] >= 0 && ptsList[i] !== dtsList[i]) {
                shifts = [];
                break;
            }
        }
        if (shifts) {
            for (i = 0; i < n; i++) {
                var sh = (ptsList[i] >= 0 && dtsList[i] >= 0) ? tsDelta(ptsList[i], dtsList[i]) : 0;
                if (sh < -CLOCK * 10 || sh > CLOCK * 10) sh = 0;
                if (sh < minShift) minShift = sh;
                shifts.push(sh);
            }
            if (minShift < 0) {
                for (i = 0; i < n; i++) shifts[i] -= minShift;
            }
        }

        var ftyp = makeBox('ftyp', chars('mp42'), u32(1), chars('isomiso2avc1mp41mp42'));
        var moovInfo = {
            sps: p1State.sps,
            pps: p1State.pps,
            spsList: p1State.spsList,
            ppsList: p1State.ppsList,
            w: dim.w,
            h: dim.h,
            chroma: dim.chroma,
            bitDepthLuma: dim.bitDepthLuma,
            bitDepthChroma: dim.bitDepthChroma,
            creationSec: toMp4EpochSec(opts.creationTimeMs),
            totalDur: totalDur,
            durs: durs,
            shifts: shifts,
            sizes: sizes,
            keys: keys
        };
        var dummyMoov = buildMoov(moovInfo, 0);
        var mdatDataOffset = ftyp.length + dummyMoov.length + 8;
        if (mdatDataOffset + totalMdatBytes > 0xfffffff0) {
            throw new Error('Video exceeds maximum MP4 size.');
        }
        var moov = buildMoov(moovInfo, mdatDataOffset);
        var mdatHeader = Buffer.allocUnsafe(8);
        mdatHeader.writeUInt32BE((totalMdatBytes + 8) >>> 0, 0);
        mdatHeader.write('mdat', 4, 4, 'ascii');

        outFd = fs.openSync(partPath, 'w', 0o644);
        fs.writeSync(outFd, ftyp, 0, ftyp.length);
        fs.writeSync(outFd, moov, 0, moov.length);
        fs.writeSync(outFd, mdatHeader, 0, mdatHeader.length);

        // Pass 2: stream AVCC NAL units directly into mdat via a bounded write buffer.
        var p2State = { sps: null, pps: null, requireKeyFirst: true };
        var frameIdx = 0;
        var writtenMdat = 0;
        var outChunks = [];
        var outQueued = 0;

        function flushOut() {
            if (outQueued === 0) return;
            var merged = outChunks.length === 1 ? outChunks[0] : Buffer.concat(outChunks, outQueued);
            fs.writeSync(outFd, merged, 0, merged.length);
            outChunks = [];
            outQueued = 0;
        }

        function queueBuf(b) {
            outChunks.push(b);
            outQueued += b.length;
            if (outQueued >= WRITE_FLUSH_BYTES) {
                flushOut();
            }
        }

        return streamAccessUnits(inFd, fileSize, probe.start, probe.videoPid, {
            shouldCancel: opts.shouldCancel,
            onFraction: function (frac) { reportPct(45 + frac * 54); }
        }, function (auBuf) {
            var f = filterFrameNals(auBuf, p2State, frameNalLens[frameIdx]);
            if (!f.hasVcl || f.sampleSize === 0) return;
            if (!p2State.sps || !p2State.pps) return;
            if (frameIdx === 0 && !f.isKey) return;
            if (frameIdx >= sizes.length) return;
            p2State.requireKeyFirst = false;

            var sampleBuf = Buffer.allocUnsafe(f.sampleSize);
            var at = 0;
            for (var j = 0; j < f.keep.length; j++) {
                var s = f.keep[j][0];
                var e = f.keep[j][1];
                var len = e - s;
                sampleBuf.writeUInt32BE(len >>> 0, at);
                auBuf.copy(sampleBuf, at + 4, s, e);
                at += 4 + len;
            }
            queueBuf(sampleBuf);
            writtenMdat += f.sampleSize;
            frameIdx++;
        }).then(function () {
            flushOut();
            if (writtenMdat !== totalMdatBytes) {
                throw new Error('MP4 stream size mismatch.');
            }
            var finalBytes = mdatDataOffset + writtenMdat;
            cleanup(false);
            try { fs.chmodSync(partPath, 0o644); } catch (e) {}
            fs.renameSync(partPath, destPath);
            reportPct(100);
            return {
                frames: frameIdx,
                durationSec: totalDur / CLOCK,
                width: dim.w,
                height: dim.h,
                codec: 'avc1.' + hex2(p1State.sps[1]) + hex2(p1State.sps[2]) + hex2(p1State.sps[3]),
                outputBytes: finalBytes
            };
        });
    }).catch(function (err) {
        cleanup(true);
        throw err;
    });
}

/**
 * Chunked async file copy into a caller-owned /tmp staging path (for sending original .ts
 * files via mgu-localsend while keeping RAM under ~1 MB and keeping UI responsive).
 */
function copyToTempAsync(srcPath, destPath, opts) {
    opts = opts || {};
    var partPath = destPath + '.part';
    var bufSize = 512 * 1024;

    return new Promise(function (resolve, reject) {
        var inFd = -1;
        var outFd = -1;
        var total = 0;
        var done = 0;
        var buf = Buffer.allocUnsafe(bufSize);

        function cleanup(removePart) {
            if (inFd >= 0) {
                try { fs.closeSync(inFd); } catch (e) {}
                inFd = -1;
            }
            if (outFd >= 0) {
                try { fs.closeSync(outFd); } catch (e) {}
                outFd = -1;
            }
            if (removePart) {
                try { fs.unlinkSync(partPath); } catch (e) {}
            }
        }

        try {
            var st = fs.statSync(srcPath);
            if (!st.isFile()) {
                reject(new Error('Source video file not found.'));
                return;
            }
            total = st.size;
            inFd = fs.openSync(srcPath, 'r');
            outFd = fs.openSync(partPath, 'w', 0o644);
        } catch (err) {
            cleanup(true);
            reject(err);
            return;
        }

        function pump() {
            if (typeof opts.shouldCancel === 'function' && opts.shouldCancel()) {
                cleanup(true);
                reject(new Error('Cancelled'));
                return;
            }
            try {
                var n = fs.readSync(inFd, buf, 0, buf.length, null);
                if (n <= 0) {
                    cleanup(false);
                    try { fs.chmodSync(partPath, 0o644); } catch (e) {}
                    fs.renameSync(partPath, destPath);
                    if (typeof opts.onProgress === 'function') opts.onProgress(100);
                    resolve({ outputBytes: done });
                    return;
                }
                fs.writeSync(outFd, buf, 0, n);
                done += n;
                if (typeof opts.onProgress === 'function' && total > 0) {
                    opts.onProgress(Math.min(99, Math.round((done * 100) / total)));
                }
                setImmediate(pump);
            } catch (err) {
                cleanup(true);
                reject(err);
            }
        }

        setImmediate(pump);
    });
}

module.exports = {
    remuxTsToMp4: remuxTsToMp4,
    copyToTempAsync: copyToTempAsync,
    parseSpsDimensions: parseSpsDimensions,
    splitAnnexBNals: splitAnnexBNals
};
