'use strict';
/**
 * h264_cavlc.js - Exact ITU-T H.264 Constrained Baseline CAVLC slice bit-end scanner.
 *
 * Why this exists:
 *   BMW MGU Drive Recorder's hardware MPEG-TS muxer pads the unused tail of the final
 *   188-byte TS packet of each video frame with 0..183 raw 0xFF stuffing bytes directly
 *   appended to the H.264 slice NAL unit (without an MPEG-TS adaptation field or filler
 *   NAL start code). Software decoders (mpv/ffmpeg) stop after the final macroblock and
 *   ignore the trailing bytes, whereas Apple's hardware VideoToolbox decoder (iPhone
 *   Photos & macOS QuickTime) strictly validates rbsp_trailing_bits() from the end of
 *   the NAL unit and rejects even a single trailing 0xFF byte (-12909 / -12137).
 *
 *   Naively stripping all trailing 0xFF bytes corrupts ~1% of frames whose final real
 *   CAVLC slice byte happens to be 0xFF (7 data ones + rbsp_stop_one_bit). This module
 *   parses H.264 Baseline CAVLC slice syntax (no IDCT, dequant, or motion compensation)
 *   to locate the exact raw byte end of the slice (including 00 00 03 EPB accounting)
 *   and verifies both rbsp_trailing_bits() and that every trimmed byte is 0xFF.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var EPB_PATTERN = Buffer.from([0, 0, 3]);

// ITU-T H.264 Table 9-4: coded_block_pattern (ChromaArrayType == 1 / 4:2:0)
var CBP_INTRA = new Uint8Array([
    47, 31, 15, 0, 23, 27, 29, 30, 7, 11, 13, 14, 39, 43, 45, 46,
    16, 3, 5, 10, 12, 19, 21, 26, 28, 35, 37, 42, 44, 1, 2, 4,
    8, 17, 18, 20, 24, 6, 9, 22, 25, 32, 33, 34, 36, 40, 38, 41
]);

var CBP_INTER = new Uint8Array([
    0, 16, 1, 2, 4, 8, 32, 3, 5, 10, 12, 15, 47, 7, 11, 13,
    14, 6, 9, 31, 35, 37, 42, 44, 33, 34, 36, 40, 39, 43, 45, 46,
    17, 18, 20, 24, 19, 21, 26, 28, 23, 27, 29, 30, 22, 25, 38, 41
]);

// Compact 2-level VLC table compiler (primary[256] for <= 8-bit codes, subTables for 9..16-bit).
function buildVlc(entries) {
    var primary = new Int32Array(256);
    var i;
    for (i = 0; i < 256; i++) primary[i] = -1;
    var subTables = [];

    for (i = 0; i < entries.length; i++) {
        var code = entries[i][0];
        var len = entries[i][1];
        var sym = entries[i][2];
        var packed = (sym << 5) | len;
        if (len <= 8) {
            var shift = 8 - len;
            var base = code << shift;
            var fill = 1 << shift;
            for (var k = 0; k < fill; k++) {
                primary[base + k] = packed;
            }
        } else {
            var rem = len - 8;
            var hi = code >>> rem;
            var subIdx;
            if (primary[hi] >= -1) {
                subIdx = subTables.length;
                var sub = new Int32Array(256);
                for (var s = 0; s < 256; s++) sub[s] = -1;
                subTables.push(sub);
                primary[hi] = -(subIdx + 2);
            } else {
                subIdx = (~primary[hi]) - 1;
            }
            var loMask = (1 << rem) - 1;
            var loShift = 8 - rem;
            var loBase = (code & loMask) << loShift;
            var loFill = 1 << loShift;
            var tbl = subTables[subIdx];
            var packedRem = (sym << 5) | rem;
            for (var j = 0; j < loFill; j++) {
                tbl[loBase + j] = packedRem;
            }
        }
    }
    return { primary: primary, sub: subTables };
}

function compileCoeffTokenTable(rows) {
    var entries = [];
    for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        entries.push([r[2], r[3], (r[0] << 2) | r[1]]);
    }
    return buildVlc(entries);
}

// ITU-T H.264 Table 9-5: coeff_token for 0 <= nC < 2
var CT_VLC_0 = compileCoeffTokenTable([
    [0, 0, 1, 1],
    [1, 0, 5, 6], [1, 1, 1, 2],
    [2, 0, 7, 8], [2, 1, 4, 6], [2, 2, 1, 3],
    [3, 0, 7, 9], [3, 1, 6, 8], [3, 2, 5, 7], [3, 3, 3, 5],
    [4, 0, 7, 10], [4, 1, 6, 9], [4, 2, 5, 8], [4, 3, 3, 6],
    [5, 0, 7, 11], [5, 1, 6, 10], [5, 2, 5, 9], [5, 3, 4, 7],
    [6, 0, 15, 13], [6, 1, 6, 11], [6, 2, 5, 10], [6, 3, 4, 8],
    [7, 0, 11, 13], [7, 1, 14, 13], [7, 2, 5, 11], [7, 3, 4, 9],
    [8, 0, 8, 13], [8, 1, 10, 13], [8, 2, 13, 13], [8, 3, 4, 10],
    [9, 0, 15, 14], [9, 1, 14, 14], [9, 2, 9, 13], [9, 3, 4, 11],
    [10, 0, 11, 14], [10, 1, 10, 14], [10, 2, 13, 14], [10, 3, 12, 13],
    [11, 0, 15, 15], [11, 1, 14, 15], [11, 2, 9, 14], [11, 3, 12, 14],
    [12, 0, 11, 15], [12, 1, 10, 15], [12, 2, 13, 15], [12, 3, 8, 14],
    [13, 0, 15, 16], [13, 1, 1, 15], [13, 2, 9, 15], [13, 3, 12, 15],
    [14, 0, 11, 16], [14, 1, 14, 16], [14, 2, 13, 16], [14, 3, 8, 15],
    [15, 0, 7, 16], [15, 1, 10, 16], [15, 2, 9, 16], [15, 3, 12, 16],
    [16, 0, 4, 16], [16, 1, 6, 16], [16, 2, 5, 16], [16, 3, 8, 16]
]);

// ITU-T H.264 Table 9-5: coeff_token for 2 <= nC < 4
var CT_VLC_1 = compileCoeffTokenTable([
    [0, 0, 3, 2],
    [1, 0, 11, 6], [1, 1, 2, 2],
    [2, 0, 7, 6], [2, 1, 7, 5], [2, 2, 3, 3],
    [3, 0, 7, 7], [3, 1, 10, 6], [3, 2, 9, 6], [3, 3, 5, 4],
    [4, 0, 7, 8], [4, 1, 6, 6], [4, 2, 5, 6], [4, 3, 4, 4],
    [5, 0, 4, 8], [5, 1, 6, 7], [5, 2, 5, 7], [5, 3, 6, 5],
    [6, 0, 7, 9], [6, 1, 6, 8], [6, 2, 5, 8], [6, 3, 8, 6],
    [7, 0, 15, 11], [7, 1, 6, 9], [7, 2, 5, 9], [7, 3, 4, 6],
    [8, 0, 11, 11], [8, 1, 14, 11], [8, 2, 13, 11], [8, 3, 4, 7],
    [9, 0, 15, 12], [9, 1, 10, 11], [9, 2, 9, 11], [9, 3, 4, 9],
    [10, 0, 11, 12], [10, 1, 14, 12], [10, 2, 13, 12], [10, 3, 12, 11],
    [11, 0, 8, 12], [11, 1, 10, 12], [11, 2, 9, 12], [11, 3, 8, 11],
    [12, 0, 15, 13], [12, 1, 14, 13], [12, 2, 13, 13], [12, 3, 12, 12],
    [13, 0, 11, 13], [13, 1, 10, 13], [13, 2, 9, 13], [13, 3, 12, 13],
    [14, 0, 7, 13], [14, 1, 11, 14], [14, 2, 6, 13], [14, 3, 8, 13],
    [15, 0, 9, 14], [15, 1, 8, 14], [15, 2, 10, 14], [15, 3, 1, 13],
    [16, 0, 7, 14], [16, 1, 6, 14], [16, 2, 5, 14], [16, 3, 4, 14]
]);

// ITU-T H.264 Table 9-5: coeff_token for 4 <= nC < 8
var CT_VLC_2 = compileCoeffTokenTable([
    [0, 0, 15, 4],
    [1, 0, 15, 6], [1, 1, 14, 4],
    [2, 0, 11, 6], [2, 1, 15, 5], [2, 2, 13, 4],
    [3, 0, 8, 6], [3, 1, 12, 5], [3, 2, 14, 5], [3, 3, 12, 4],
    [4, 0, 15, 7], [4, 1, 10, 5], [4, 2, 11, 5], [4, 3, 11, 4],
    [5, 0, 11, 7], [5, 1, 8, 5], [5, 2, 9, 5], [5, 3, 10, 4],
    [6, 0, 9, 7], [6, 1, 14, 6], [6, 2, 13, 6], [6, 3, 9, 4],
    [7, 0, 8, 7], [7, 1, 10, 6], [7, 2, 9, 6], [7, 3, 8, 4],
    [8, 0, 15, 8], [8, 1, 14, 7], [8, 2, 13, 7], [8, 3, 13, 5],
    [9, 0, 11, 8], [9, 1, 14, 8], [9, 2, 10, 7], [9, 3, 12, 6],
    [10, 0, 15, 9], [10, 1, 10, 8], [10, 2, 13, 8], [10, 3, 12, 7],
    [11, 0, 11, 9], [11, 1, 14, 9], [11, 2, 9, 8], [11, 3, 12, 8],
    [12, 0, 8, 9], [12, 1, 10, 9], [12, 2, 13, 9], [12, 3, 8, 8],
    [13, 0, 13, 10], [13, 1, 7, 9], [13, 2, 9, 9], [13, 3, 12, 9],
    [14, 0, 9, 10], [14, 1, 12, 10], [14, 2, 11, 10], [14, 3, 10, 10],
    [15, 0, 5, 10], [15, 1, 8, 10], [15, 2, 7, 10], [15, 3, 6, 10],
    [16, 0, 1, 10], [16, 1, 4, 10], [16, 2, 3, 10], [16, 3, 2, 10]
]);

// ITU-T H.264 Table 9-5: coeff_token for ChromaDC 2x2 (nC == -1)
var CT_VLC_CHROMA_DC = compileCoeffTokenTable([
    [0, 0, 1, 2],
    [1, 0, 7, 6], [1, 1, 1, 1],
    [2, 0, 4, 6], [2, 1, 6, 6], [2, 2, 1, 3],
    [3, 0, 3, 6], [3, 1, 3, 7], [3, 2, 2, 7], [3, 3, 5, 6],
    [4, 0, 2, 6], [4, 1, 3, 8], [4, 2, 2, 8], [4, 3, 0, 7]
]);

// ITU-T H.264 Table 9-7: total_zeros for 4x4 blocks (indexed by totalCoeff 1..15)
var TZ_4X4_RAW = [
    null,
    [[1, 1], [3, 3], [2, 3], [3, 4], [2, 4], [3, 5], [2, 5], [3, 6], [2, 6], [3, 7], [2, 7], [3, 8], [2, 8], [3, 9], [2, 9], [1, 9]],
    [[7, 3], [6, 3], [5, 3], [4, 3], [3, 3], [5, 4], [4, 4], [3, 4], [2, 4], [3, 5], [2, 5], [3, 6], [2, 6], [1, 6], [0, 6]],
    [[5, 4], [7, 3], [6, 3], [5, 3], [4, 4], [3, 4], [4, 3], [3, 3], [2, 4], [3, 5], [2, 5], [1, 6], [1, 5], [0, 6]],
    [[3, 5], [7, 3], [5, 4], [4, 4], [6, 3], [5, 3], [4, 3], [3, 4], [3, 3], [2, 4], [2, 5], [1, 5], [0, 5]],
    [[5, 4], [4, 4], [3, 4], [7, 3], [6, 3], [5, 3], [4, 3], [3, 3], [2, 4], [1, 5], [1, 4], [0, 5]],
    [[1, 6], [1, 5], [7, 3], [6, 3], [5, 3], [4, 3], [3, 3], [2, 3], [1, 4], [1, 3], [0, 6]],
    [[1, 6], [1, 5], [5, 3], [4, 3], [3, 3], [3, 2], [2, 3], [1, 4], [1, 3], [0, 6]],
    [[1, 6], [1, 4], [1, 5], [3, 3], [3, 2], [2, 2], [2, 3], [1, 3], [0, 6]],
    [[1, 6], [0, 6], [1, 4], [3, 2], [2, 2], [1, 3], [1, 2], [1, 5]],
    [[1, 5], [0, 5], [1, 3], [3, 2], [2, 2], [1, 2], [1, 4]],
    [[0, 4], [1, 4], [1, 3], [2, 3], [1, 1], [3, 3]],
    [[0, 4], [1, 4], [1, 2], [1, 1], [1, 3]],
    [[0, 3], [1, 3], [1, 1], [1, 2]],
    [[0, 2], [1, 2], [1, 1]],
    [[0, 1], [1, 1]]
];

var TZ_4X4_VLC = [null];
for (var tzi = 1; tzi <= 15; tzi++) {
    var tzRow = TZ_4X4_RAW[tzi];
    var tzEnt = [];
    for (var tz = 0; tz < tzRow.length; tz++) {
        tzEnt.push([tzRow[tz][0], tzRow[tz][1], tz]);
    }
    TZ_4X4_VLC.push(buildVlc(tzEnt));
}

// ITU-T H.264 Table 9-8: total_zeros for ChromaDC 2x2 blocks (totalCoeff 1..3)
var TZ_CHROMA_DC_VLC = [
    null,
    buildVlc([[1, 1, 0], [1, 2, 1], [1, 3, 2], [0, 3, 3]]),
    buildVlc([[1, 1, 0], [1, 2, 1], [0, 2, 2]]),
    buildVlc([[1, 1, 0], [0, 1, 1]])
];

// ITU-T H.264 Table 9-10: run_before (zerosLeft = 1..6, and >= 7 at index 7)
var RUN_BEFORE_VLC = [
    null,
    buildVlc([[1, 1, 0], [0, 1, 1]]),
    buildVlc([[1, 1, 0], [1, 2, 1], [0, 2, 2]]),
    buildVlc([[3, 2, 0], [2, 2, 1], [1, 2, 2], [0, 2, 3]]),
    buildVlc([[3, 2, 0], [2, 2, 1], [1, 2, 2], [1, 3, 3], [0, 3, 4]]),
    buildVlc([[3, 2, 0], [2, 2, 1], [3, 3, 2], [2, 3, 3], [1, 3, 4], [0, 3, 5]]),
    buildVlc([[3, 2, 0], [0, 3, 1], [1, 3, 2], [3, 3, 3], [2, 3, 4], [5, 3, 5], [4, 3, 6]]),
    buildVlc([
        [7, 3, 0], [6, 3, 1], [5, 3, 2], [4, 3, 3], [3, 3, 4], [2, 3, 5], [1, 3, 6],
        [1, 4, 7], [1, 5, 8], [1, 6, 9], [1, 7, 10], [1, 8, 11], [1, 9, 12], [1, 10, 13], [1, 11, 14]
    ])
];

var BLK4X4_X = new Uint8Array([0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3]);
var BLK4X4_Y = new Uint8Array([0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3]);
var SUB_MB_PARTS = new Uint8Array([1, 2, 2, 4]);

function stripEpb(buf, start, end, ctx) {
    var rawLen = end - start;
    var out = ctx && ctx.rbspScratch && ctx.rbspScratch.length >= rawLen
        ? ctx.rbspScratch
        : Buffer.allocUnsafe(rawLen);
    if (ctx) ctx.rbspScratch = out;
    var epbPos = [];
    var zeros = 0;
    var o = 0;
    for (var i = start; i < end; i++) {
        var b = buf[i];
        if (zeros === 2 && b === 3) {
            epbPos.push(o);
            zeros = 0;
            continue;
        }
        out[o++] = b;
        if (b === 0) {
            if (zeros < 2) zeros++;
        } else {
            zeros = 0;
        }
    }
    return { rbsp: out, len: o, epbPos: epbPos };
}

/**
 * Zero-EPB fast RBSP bit reader keeping bitBuf strictly signed int32 (Smi/int32 friendly).
 */
function RbspBitReader(buf, start, end) {
    this.buf = buf;
    this.pos = start | 0;
    this.end = end | 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
    this.eof = false;
}

RbspBitReader.prototype.refill = function () {
    var buf = this.buf;
    var pos = this.pos;
    var end = this.end;
    var bitBuf = this.bitBuf;
    var bitCnt = this.bitCnt;
    while (bitCnt <= 24 && pos < end) {
        bitBuf = (bitBuf | (buf[pos++] << (24 - bitCnt))) | 0;
        bitCnt += 8;
    }
    this.pos = pos;
    this.bitBuf = bitBuf;
    this.bitCnt = bitCnt;
};

RbspBitReader.prototype.readBits = function (n) {
    if (n === 0) return 0;
    if (this.bitCnt < n) {
        this.refill();
        if (this.bitCnt < n) { this.eof = true; return 0; }
    }
    var val = this.bitBuf >>> (32 - n);
    this.bitBuf = n === 32 ? 0 : (this.bitBuf << n);
    this.bitCnt -= n;
    return val;
};

RbspBitReader.prototype.skipBits = function (n) {
    if (n === 0) return;
    if (this.bitCnt < n) {
        this.refill();
        if (this.bitCnt < n) { this.eof = true; this.bitBuf = 0; this.bitCnt = 0; return; }
    }
    this.bitBuf = n === 32 ? 0 : (this.bitBuf << n);
    this.bitCnt -= n;
};

RbspBitReader.prototype.readBit = function () {
    if (this.bitCnt === 0) {
        this.refill();
        if (this.bitCnt === 0) { this.eof = true; return 0; }
    }
    var b = this.bitBuf >>> 31;
    this.bitBuf = this.bitBuf << 1;
    this.bitCnt--;
    return b;
};

RbspBitReader.prototype.readUnaryZeros = function () {
    if (this.bitCnt < 16) this.refill();
    var lz = Math.clz32(this.bitBuf);
    if (lz < this.bitCnt) {
        var consume = lz + 1;
        this.bitBuf = consume === 32 ? 0 : (this.bitBuf << consume);
        this.bitCnt -= consume;
        return lz;
    }
    var total = this.bitCnt;
    this.bitBuf = 0;
    this.bitCnt = 0;
    while (true) {
        this.refill();
        if (this.bitCnt === 0) { this.eof = true; return -1; }
        var c = Math.clz32(this.bitBuf);
        if (c < this.bitCnt) {
            var cons = c + 1;
            this.bitBuf = cons === 32 ? 0 : (this.bitBuf << cons);
            this.bitCnt -= cons;
            return total + c;
        }
        total += this.bitCnt;
        this.bitBuf = 0;
        this.bitCnt = 0;
        if (total > 32) { this.eof = true; return -1; }
    }
};

RbspBitReader.prototype.ue = function () {
    if (this.bitCnt < 16) this.refill();
    var lz = Math.clz32(this.bitBuf);
    if (lz < this.bitCnt && lz < 16) {
        if (lz === 0) {
            this.bitBuf = this.bitBuf << 1;
            this.bitCnt--;
            return 0;
        }
        var total = (lz << 1) + 1;
        if (this.bitCnt < total) {
            this.refill();
            if (this.bitCnt < total) { this.eof = true; return 0; }
        }
        var val = (this.bitBuf >>> (32 - total)) - 1;
        this.bitBuf = total === 32 ? 0 : (this.bitBuf << total);
        this.bitCnt -= total;
        return val;
    }
    var z = this.readUnaryZeros();
    if (z < 0 || z > 31) { this.eof = true; return 0; }
    if (z === 0) return 0;
    return ((1 << z) - 1) + this.readBits(z);
};

RbspBitReader.prototype.se = function () {
    var v = this.ue();
    return (v & 1) ? ((v + 1) >>> 1) : -(v >>> 1);
};

RbspBitReader.prototype.te = function (range) {
    if (range === 1) return 1 - this.readBit();
    return this.ue();
};

RbspBitReader.prototype.readVlc = function (vlc) {
    if (this.bitCnt < 16) this.refill();
    var entry = vlc.primary[this.bitBuf >>> 24];
    if (entry >= 0) {
        var len = entry & 31;
        if (this.bitCnt < len) { this.eof = true; return -1; }
        this.bitBuf = this.bitBuf << len;
        this.bitCnt -= len;
        return entry >>> 5;
    }
    if (entry === -1 || this.bitCnt < 8) { this.eof = true; return -1; }
    this.bitBuf = this.bitBuf << 8;
    this.bitCnt -= 8;
    var subEntry = vlc.sub[(~entry) - 1][this.bitBuf >>> 24];
    if (subEntry < 0) { this.eof = true; return -1; }
    var remLen = subEntry & 31;
    if (this.bitCnt < remLen) { this.eof = true; return -1; }
    this.bitBuf = this.bitBuf << remLen;
    this.bitCnt -= remLen;
    return subEntry >>> 5;
};

RbspBitReader.prototype.hasMoreRbspData = function () {
    var remBytes = this.end - this.pos;
    var totalBits = this.bitCnt + remBytes * 8;
    if (totalBits === 0) return false;
    if (remBytes === 0) {
        var m = this.bitCnt === 32 ? 0xffffffff : (((1 << this.bitCnt) - 1) << (32 - this.bitCnt)) >>> 0;
        return ((this.bitBuf & m) >>> 0) !== ((1 << 31) >>> 0);
    }
    return !(this.bitCnt === 0 && remBytes === 1 && this.buf[this.pos] === 0x80);
};

/**
 * Parse SPS + PPS into a reusable context for CAVLC slice trimming.
 * Returns null if the stream is not progressive 4:2:0 CAVLC without slice groups / 8x8 transform.
 */
function buildTrimContext(spsBuf, ppsBuf) {
    if (!spsBuf || spsBuf.length < 4 || !ppsBuf || ppsBuf.length < 2) return null;

    var spsStrip = stripEpb(spsBuf, 1, spsBuf.length, null);
    var sr = new RbspBitReader(spsStrip.rbsp, 0, spsStrip.len);
    var profileIdc = sr.readBits(8);
    sr.skipBits(16);
    var spsId = sr.ue();
    var chroma = 1;
    var highProfiles = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
    if (highProfiles.indexOf(profileIdc) >= 0) {
        chroma = sr.ue();
        if (chroma === 3) sr.readBit();
        sr.ue();
        sr.ue();
        sr.readBit();
        if (sr.readBit()) {
            var scCount = chroma !== 3 ? 8 : 12;
            for (var s = 0; s < scCount; s++) {
                if (!sr.readBit()) continue;
                var last = 8;
                var next = 8;
                var sz = s < 6 ? 16 : 64;
                for (var j = 0; j < sz; j++) {
                    if (next !== 0) next = (last + sr.se() + 256) & 255;
                    last = next === 0 ? last : next;
                }
            }
        }
    }

    var log2MaxFrameNum = sr.ue() + 4;
    var pocType = sr.ue();
    var log2MaxPocLsb = 0;
    var deltaPicOrderAlwaysZero = 0;
    if (pocType === 0) {
        log2MaxPocLsb = sr.ue() + 4;
    } else if (pocType === 1) {
        deltaPicOrderAlwaysZero = sr.readBit();
        sr.se();
        sr.se();
        var numRefPoc = sr.ue();
        for (var k = 0; k < numRefPoc && k < 256; k++) sr.se();
    }
    sr.ue();
    sr.readBit();
    var wMbs = sr.ue() + 1;
    var hMbs = sr.ue() + 1;
    var frameMbsOnly = sr.readBit();
    if (sr.eof || chroma !== 1 || frameMbsOnly !== 1 || wMbs <= 0 || hMbs <= 0 || wMbs > 512 || hMbs > 512) {
        return null;
    }

    var ppsStrip = stripEpb(ppsBuf, 1, ppsBuf.length, null);
    var pr = new RbspBitReader(ppsStrip.rbsp, 0, ppsStrip.len);
    var ppsId = pr.ue();
    var ppsSpsId = pr.ue();
    var entropyMode = pr.readBit();
    var bottomFieldPoc = pr.readBit();
    var numSliceGroupsMinus1 = pr.ue();
    var numRefIdxL0Default = pr.ue();
    pr.ue();
    var weightedPredFlag = pr.readBit();
    pr.skipBits(2);
    pr.se();
    pr.se();
    pr.se();
    var deblockingControl = pr.readBit();
    pr.readBit();
    var redundantPicCnt = pr.readBit();
    if (pr.eof || ppsSpsId !== spsId || entropyMode !== 0 || numSliceGroupsMinus1 !== 0) {
        return null;
    }
    if (pr.hasMoreRbspData()) {
        if (pr.readBit() === 1) return null;
    }

    return {
        spsId: spsId,
        ppsId: ppsId,
        log2MaxFrameNum: log2MaxFrameNum,
        pocType: pocType,
        log2MaxPocLsb: log2MaxPocLsb,
        deltaPicOrderAlwaysZero: deltaPicOrderAlwaysZero,
        wMbs: wMbs,
        hMbs: hMbs,
        picSizeInMbs: wMbs * hMbs,
        bottomFieldPoc: bottomFieldPoc,
        numRefIdxL0Default: numRefIdxL0Default,
        weightedPredFlag: weightedPredFlag,
        deblockingControl: deblockingControl,
        redundantPicCnt: redundantPicCnt,
        topLuma: new Uint8Array(wMbs * 4),
        leftLuma: new Uint8Array(4),
        curLuma: new Uint8Array(16),
        topCb: new Uint8Array(wMbs * 2),
        leftCb: new Uint8Array(2),
        curCb: new Uint8Array(4),
        topCr: new Uint8Array(wMbs * 2),
        leftCr: new Uint8Array(2),
        curCr: new Uint8Array(4),
        rbspScratch: null
    };
}

function readResidualBlockCavlc(r, maxNumCoeff, nC) {
    var totalCoeff;
    var trailingOnes;

    if (nC >= 8) {
        var fCode = r.readBits(6);
        if (r.eof) return -1;
        if (fCode === 3) {
            totalCoeff = 0;
            trailingOnes = 0;
        } else {
            totalCoeff = (fCode >>> 2) + 1;
            trailingOnes = fCode & 3;
        }
    } else {
        var ctSym = r.readVlc(nC < 0 ? CT_VLC_CHROMA_DC : (nC < 2 ? CT_VLC_0 : (nC < 4 ? CT_VLC_1 : CT_VLC_2)));
        if (ctSym < 0) return -1;
        totalCoeff = ctSym >>> 2;
        trailingOnes = ctSym & 3;
    }

    if (totalCoeff === 0) return 0;
    if (totalCoeff > maxNumCoeff) return -1;

    if (trailingOnes > 0) r.skipBits(trailingOnes);

    var suffixLength = (totalCoeff > 10 && trailingOnes < 3) ? 1 : 0;
    var remLevels = totalCoeff - trailingOnes;
    for (var i = 0; i < remLevels; i++) {
        var levelPrefix = r.readUnaryZeros();
        if (levelPrefix < 0) return -1;
        var levelSuffixSize = suffixLength;
        if (levelPrefix === 14 && suffixLength === 0) {
            levelSuffixSize = 4;
        } else if (levelPrefix >= 15) {
            levelSuffixSize = levelPrefix - 3;
        }
        var levelSuffix = levelSuffixSize > 0 ? r.readBits(levelSuffixSize) : 0;
        var levelCode = ((levelPrefix < 15 ? levelPrefix : 15) << suffixLength) + levelSuffix;
        if (levelPrefix >= 15 && suffixLength === 0) levelCode += 15;
        if (levelPrefix >= 16) levelCode += (1 << (levelPrefix - 3)) - 4096;
        if (i === 0 && trailingOnes < 3) levelCode += 2;
        var absLevel = (levelCode >>> 1) + 1;
        if (suffixLength === 0) suffixLength = 1;
        if (absLevel > (3 << (suffixLength - 1)) && suffixLength < 6) suffixLength++;
    }

    var zerosLeft = 0;
    if (totalCoeff < maxNumCoeff) {
        zerosLeft = r.readVlc(maxNumCoeff === 4 ? TZ_CHROMA_DC_VLC[totalCoeff] : TZ_4X4_VLC[totalCoeff]);
        if (zerosLeft < 0) return -1;
    }

    for (var j = 0; j < totalCoeff - 1; j++) {
        if (zerosLeft <= 0) break;
        var rb = r.readVlc(RUN_BEFORE_VLC[zerosLeft < 7 ? zerosLeft : 7]);
        if (rb < 0) return -1;
        zerosLeft -= rb;
        if (zerosLeft < 0) return -1;
    }

    return totalCoeff;
}

function commitMbNeighbors(ctx, mbX) {
    var topOff4 = mbX << 2;
    var topOff2 = mbX << 1;
    var curL = ctx.curLuma;
    var leftL = ctx.leftLuma;
    var topL = ctx.topLuma;
    leftL[0] = curL[3];
    leftL[1] = curL[7];
    leftL[2] = curL[11];
    leftL[3] = curL[15];
    topL[topOff4] = curL[12];
    topL[topOff4 + 1] = curL[13];
    topL[topOff4 + 2] = curL[14];
    topL[topOff4 + 3] = curL[15];

    var curCb = ctx.curCb;
    ctx.leftCb[0] = curCb[1];
    ctx.leftCb[1] = curCb[3];
    ctx.topCb[topOff2] = curCb[2];
    ctx.topCb[topOff2 + 1] = curCb[3];

    var curCr = ctx.curCr;
    ctx.leftCr[0] = curCr[1];
    ctx.leftCr[1] = curCr[3];
    ctx.topCr[topOff2] = curCr[2];
    ctx.topCr[topOff2 + 1] = curCr[3];
}

function fillMbNeighbors(ctx, mbX, val) {
    var topOff4 = mbX << 2;
    var topOff2 = mbX << 1;
    ctx.leftLuma[0] = val; ctx.leftLuma[1] = val; ctx.leftLuma[2] = val; ctx.leftLuma[3] = val;
    ctx.topLuma[topOff4] = val; ctx.topLuma[topOff4 + 1] = val; ctx.topLuma[topOff4 + 2] = val; ctx.topLuma[topOff4 + 3] = val;
    ctx.leftCb[0] = val; ctx.leftCb[1] = val;
    ctx.topCb[topOff2] = val; ctx.topCb[topOff2 + 1] = val;
    ctx.leftCr[0] = val; ctx.leftCr[1] = val;
    ctx.topCr[topOff2] = val; ctx.topCr[topOff2 + 1] = val;
}

function readChromaResidual(r, ctx, mbX, mbY, cbpChroma) {
    var curCb = ctx.curCb;
    var curCr = ctx.curCr;
    if (cbpChroma === 0) {
        curCb[0] = 0; curCb[1] = 0; curCb[2] = 0; curCb[3] = 0;
        curCr[0] = 0; curCr[1] = 0; curCr[2] = 0; curCr[3] = 0;
        return true;
    }
    if (readResidualBlockCavlc(r, 4, -1) < 0) return false;
    if (readResidualBlockCavlc(r, 4, -1) < 0) return false;

    if (cbpChroma === 1) {
        curCb[0] = 0; curCb[1] = 0; curCb[2] = 0; curCb[3] = 0;
        curCr[0] = 0; curCr[1] = 0; curCr[2] = 0; curCr[3] = 0;
        return true;
    }

    var leftCb = ctx.leftCb;
    var topCb = ctx.topCb;
    var leftCr = ctx.leftCr;
    var topCr = ctx.topCr;
    var topOff2 = mbX << 1;
    var b, bx, by, hasA, hasB, nA, nB, nc, tc;

    for (b = 0; b < 4; b++) {
        bx = b & 1;
        by = b >>> 1;
        hasA = bx > 0 || mbX > 0;
        hasB = by > 0 || mbY > 0;
        nA = bx > 0 ? curCb[b - 1] : (mbX > 0 ? leftCb[by] : 0);
        nB = by > 0 ? curCb[bx] : (mbY > 0 ? topCb[topOff2 + bx] : 0);
        nc = (hasA && hasB) ? ((nA + nB + 1) >>> 1) : (hasA ? nA : (hasB ? nB : 0));
        tc = readResidualBlockCavlc(r, 15, nc);
        if (tc < 0) return false;
        curCb[b] = tc;
    }
    for (b = 0; b < 4; b++) {
        bx = b & 1;
        by = b >>> 1;
        hasA = bx > 0 || mbX > 0;
        hasB = by > 0 || mbY > 0;
        nA = bx > 0 ? curCr[b - 1] : (mbX > 0 ? leftCr[by] : 0);
        nB = by > 0 ? curCr[bx] : (mbY > 0 ? topCr[topOff2 + bx] : 0);
        nc = (hasA && hasB) ? ((nA + nB + 1) >>> 1) : (hasA ? nA : (hasB ? nB : 0));
        tc = readResidualBlockCavlc(r, 15, nc);
        if (tc < 0) return false;
        curCr[b] = tc;
    }
    return true;
}

function readLuma4x4Residual(r, ctx, mbX, mbY, cbpLuma) {
    var curL = ctx.curLuma;
    var leftL = ctx.leftLuma;
    var topL = ctx.topLuma;
    var topOff4 = mbX << 2;
    for (var i8 = 0; i8 < 4; i8++) {
        var base = i8 << 2;
        if ((cbpLuma & (1 << i8)) === 0) {
            for (var z = 0; z < 4; z++) {
                curL[(BLK4X4_Y[base + z] << 2) + BLK4X4_X[base + z]] = 0;
            }
        } else {
            for (var i4 = 0; i4 < 4; i4++) {
                var idx = base + i4;
                var bx = BLK4X4_X[idx];
                var by = BLK4X4_Y[idx];
                var hasA = bx > 0 || mbX > 0;
                var hasB = by > 0 || mbY > 0;
                var nA = bx > 0 ? curL[(by << 2) + (bx - 1)] : (mbX > 0 ? leftL[by] : 0);
                var nB = by > 0 ? curL[((by - 1) << 2) + bx] : (mbY > 0 ? topL[topOff4 + bx] : 0);
                var nc = (hasA && hasB) ? ((nA + nB + 1) >>> 1) : (hasA ? nA : (hasB ? nB : 0));
                var tc = readResidualBlockCavlc(r, 16, nc);
                if (tc < 0) return false;
                curL[(by << 2) + bx] = tc;
            }
        }
    }
    return true;
}

function readIntra16x16Residual(r, ctx, mbX, mbY, cbpLuma, cbpChroma) {
    var curL = ctx.curLuma;
    var leftL = ctx.leftLuma;
    var topL = ctx.topLuma;
    var topOff4 = mbX << 2;

    var hasA0 = mbX > 0;
    var hasB0 = mbY > 0;
    var nA0 = hasA0 ? leftL[0] : 0;
    var nB0 = hasB0 ? topL[topOff4] : 0;
    var dcNc = (hasA0 && hasB0) ? ((nA0 + nB0 + 1) >>> 1) : (hasA0 ? nA0 : (hasB0 ? nB0 : 0));
    if (readResidualBlockCavlc(r, 16, dcNc) < 0) return false;

    if (cbpLuma === 0) {
        for (var k = 0; k < 16; k++) curL[k] = 0;
    } else {
        for (var idx = 0; idx < 16; idx++) {
            var bx = BLK4X4_X[idx];
            var by = BLK4X4_Y[idx];
            var hasA = bx > 0 || mbX > 0;
            var hasB = by > 0 || mbY > 0;
            var nA = bx > 0 ? curL[(by << 2) + (bx - 1)] : (mbX > 0 ? leftL[by] : 0);
            var nB = by > 0 ? curL[((by - 1) << 2) + bx] : (mbY > 0 ? topL[topOff4 + bx] : 0);
            var nc = (hasA && hasB) ? ((nA + nB + 1) >>> 1) : (hasA ? nA : (hasB ? nB : 0));
            var tc = readResidualBlockCavlc(r, 15, nc);
            if (tc < 0) return false;
            curL[(by << 2) + bx] = tc;
        }
    }
    return readChromaResidual(r, ctx, mbX, mbY, cbpChroma);
}

/**
 * Given a VCL slice NAL in buf[start..end), return the exact raw NAL end offset
 * with trailing 0xFF MPEG-TS packet stuffing removed (while preserving any genuine
 * trailing 0xFF slice bytes).
 *
 * Fast path: if buf[end - 1] !== 0xFF (or ctx is null / stream unsupported / any
 * verification check fails), returns `end` untouched so the NAL is never corrupted.
 */
function findExactSliceEnd(buf, start, end, ctx) {
    if (!ctx || end <= start + 1 || buf[end - 1] !== 0xff) return end;

    var strippedEnd = end;
    while (strippedEnd > start + 1 && buf[strippedEnd - 1] === 0xff) {
        strippedEnd--;
    }

    var nalHdr = buf[start];
    var nalRefIdc = (nalHdr >>> 5) & 3;
    var nalType = nalHdr & 0x1f;
    if (nalType !== 1 && nalType !== 5) return end;

    var epbPos = null;
    var r;
    if (Buffer.isBuffer(buf) && buf.slice(start + 1, end).indexOf(EPB_PATTERN) < 0) {
        r = new RbspBitReader(buf, start + 1, end);
    } else {
        var stripped = stripEpb(buf, start + 1, end, ctx);
        epbPos = stripped.epbPos;
        r = new RbspBitReader(stripped.rbsp, 0, stripped.len);
    }

    // --- Slice Header (ITU-T H.264 §7.3.3) ---
    var firstMb = r.ue();
    if (firstMb !== 0) return end;

    var rawSliceType = r.ue();
    var sliceType = rawSliceType % 5;
    if (sliceType !== 0 && sliceType !== 2) return end;

    var ppsId = r.ue();
    if (ppsId !== ctx.ppsId) return end;

    r.skipBits(ctx.log2MaxFrameNum);
    if (nalType === 5) r.ue();

    if (ctx.pocType === 0) {
        r.skipBits(ctx.log2MaxPocLsb);
        if (ctx.bottomFieldPoc) r.se();
    } else if (ctx.pocType === 1 && !ctx.deltaPicOrderAlwaysZero) {
        r.se();
        if (ctx.bottomFieldPoc) r.se();
    }
    if (ctx.redundantPicCnt) r.ue();

    var numRefIdxL0 = ctx.numRefIdxL0Default;
    if (sliceType === 0) {
        if (r.readBit()) numRefIdxL0 = r.ue();
        if (r.readBit()) {
            for (var modGuard = 0; modGuard < 64; modGuard++) {
                var idc = r.ue();
                if (idc === 3 || r.eof) break;
                r.ue();
            }
        }
        if (ctx.weightedPredFlag) {
            r.ue();
            r.ue();
            for (var wi = 0; wi <= numRefIdxL0; wi++) {
                if (r.readBit()) { r.se(); r.se(); }
                if (r.readBit()) { r.se(); r.se(); r.se(); r.se(); }
            }
        }
    }

    if (nalRefIdc !== 0) {
        if (nalType === 5) {
            r.skipBits(2);
        } else if (r.readBit()) {
            for (var mmGuard = 0; mmGuard < 64; mmGuard++) {
                var op = r.ue();
                if (op === 0 || r.eof) break;
                if (op === 1 || op === 2 || op === 4 || op === 6) {
                    r.ue();
                } else if (op === 3) {
                    r.ue();
                    r.ue();
                }
            }
        }
    }

    r.se(); // slice_qp_delta
    if (ctx.deblockingControl) {
        var disableDeblock = r.ue();
        if (disableDeblock !== 1) {
            r.se();
            r.se();
        }
    }
    if (r.eof) return end;

    // --- Slice Data (ITU-T H.264 §7.3.4 / §7.3.5) ---
    var wMbs = ctx.wMbs;
    var picSize = ctx.picSizeInMbs;
    var mbIdx = 0;
    var mbX = 0;
    var mbY = 0;
    var isP = sliceType === 0;

    while (mbIdx < picSize) {
        if (isP) {
            var skipRun = r.ue();
            if (r.eof || mbIdx + skipRun > picSize) return end;
            for (var sk = 0; sk < skipRun; sk++) {
                fillMbNeighbors(ctx, mbX, 0);
                mbIdx++;
                mbX++;
                if (mbX === wMbs) { mbX = 0; mbY++; }
            }
            if (mbIdx >= picSize) break;
        }

        var mbType = r.ue();
        if (r.eof) return end;

        var intraType = -1;
        if (!isP) {
            intraType = mbType;
        } else if (mbType >= 5) {
            intraType = mbType - 5;
        }

        if (intraType >= 0) {
            if (intraType === 0) {
                for (var p4 = 0; p4 < 16; p4++) {
                    if (r.readBit() === 0) r.skipBits(3);
                }
                r.ue();
                var cbpIdx = r.ue();
                if (cbpIdx >= 48 || r.eof) return end;
                var cbp = CBP_INTRA[cbpIdx];
                var cbpLuma = cbp & 15;
                var cbpChroma = cbp >>> 4;
                if (cbpLuma > 0 || cbpChroma > 0) {
                    r.se();
                    if (!readLuma4x4Residual(r, ctx, mbX, mbY, cbpLuma)) return end;
                    if (!readChromaResidual(r, ctx, mbX, mbY, cbpChroma)) return end;
                    commitMbNeighbors(ctx, mbX);
                } else {
                    fillMbNeighbors(ctx, mbX, 0);
                }
            } else if (intraType <= 24) {
                var t16 = intraType - 1;
                var i16CbpChroma = (t16 >>> 2) % 3;
                var i16CbpLuma = t16 >= 12 ? 15 : 0;
                r.ue();
                r.se();
                if (!readIntra16x16Residual(r, ctx, mbX, mbY, i16CbpLuma, i16CbpChroma)) return end;
                commitMbNeighbors(ctx, mbX);
            } else if (intraType === 25) {
                var alignBits = r.bitCnt & 7;
                if (alignBits > 0) r.skipBits(alignBits);
                for (var pcm = 0; pcm < 384; pcm++) r.skipBits(8);
                if (r.eof) return end;
                fillMbNeighbors(ctx, mbX, 16);
            } else {
                return end;
            }
        } else {
            if (mbType <= 2) {
                var numPart = mbType === 0 ? 1 : 2;
                if (numRefIdxL0 > 0) {
                    for (var rp = 0; rp < numPart; rp++) r.te(numRefIdxL0);
                }
                for (var mp = 0; mp < numPart; mp++) {
                    r.se();
                    r.se();
                }
            } else {
                var s0 = r.ue();
                var s1 = r.ue();
                var s2 = r.ue();
                var s3 = r.ue();
                if (s0 > 3 || s1 > 3 || s2 > 3 || s3 > 3 || r.eof) return end;
                if (mbType === 3 && numRefIdxL0 > 0) {
                    r.te(numRefIdxL0);
                    r.te(numRefIdxL0);
                    r.te(numRefIdxL0);
                    r.te(numRefIdxL0);
                }
                var totalSubParts = SUB_MB_PARTS[s0] + SUB_MB_PARTS[s1] + SUB_MB_PARTS[s2] + SUB_MB_PARTS[s3];
                for (var sp = 0; sp < totalSubParts; sp++) {
                    r.se();
                    r.se();
                }
            }

            var pCbpIdx = r.ue();
            if (pCbpIdx >= 48 || r.eof) return end;
            var pCbp = CBP_INTER[pCbpIdx];
            var pCbpLuma = pCbp & 15;
            var pCbpChroma = pCbp >>> 4;
            if (pCbpLuma > 0 || pCbpChroma > 0) {
                r.se();
                if (!readLuma4x4Residual(r, ctx, mbX, mbY, pCbpLuma)) return end;
                if (!readChromaResidual(r, ctx, mbX, mbY, pCbpChroma)) return end;
                commitMbNeighbors(ctx, mbX);
            } else {
                fillMbNeighbors(ctx, mbX, 0);
            }
        }

        if (r.eof) return end;
        mbIdx++;
        mbX++;
        if (mbX === wMbs) { mbX = 0; mbY++; }
    }

    // --- Verify rbsp_trailing_bits(): single 1 bit followed by 0 bits to byte boundary ---
    if (r.readBit() !== 1) return end;
    var remBits = r.bitCnt & 7;
    if (remBits > 0 && r.readBits(remBits) !== 0) return end;
    if (r.eof) return end;

    var unusedBytes = r.bitCnt >>> 3;
    var exactEnd;
    if (epbPos === null) {
        exactEnd = r.pos - unusedBytes;
    } else {
        var rbspEnd = r.pos - unusedBytes;
        var extra = 0;
        for (var ei = 0; ei < epbPos.length; ei++) {
            if (epbPos[ei] < rbspEnd) extra++;
        }
        exactEnd = start + 1 + rbspEnd + extra;
    }

    // Safety invariant: every trimmed byte in [exactEnd, end) MUST be 0xFF.
    if (exactEnd < strippedEnd || exactEnd > end) return end;
    return exactEnd;
}

module.exports = {
    buildTrimContext: buildTrimContext,
    findExactSliceEnd: findExactSliceEnd
};
