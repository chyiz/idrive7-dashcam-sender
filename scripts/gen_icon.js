'use strict';
/**
 * Generates flat, minimalist 2D PNG icons for Dashcam Sender (zero dependencies, pure Node zlib):
 *   - apps/dashcam_sender/icon.png (140x140 transparent canvas with 108x108 curved badge)
 *   - apps/dashcam_sender/toolbar_icons/tb_send.png (63x54 native white playback toolbar icon)
 *   - apps/dashcam_sender/toolbar_icons/tb_delete.png (63x54 native white playback toolbar icon)
 */
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

function crc32(buf) {
    var c = 0xffffffff;
    for (var i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (var j = 0; j < 8; j++) {
            c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    var out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.slice(4, 8 + data.length)), 8 + data.length);
    return out;
}

function encodePNG(w, h, rgba) {
    var raw = Buffer.alloc((w * 4 + 1) * h);
    for (var y = 0; y < h; y++) {
        var rowOff = y * (w * 4 + 1);
        raw[rowOff] = 0;
        rgba.copy(raw, rowOff + 1, y * w * 4, (y + 1) * w * 4);
    }
    var ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

function distSegment(px, py, ax, ay, bx, by) {
    var vx = bx - ax, vy = by - ay;
    var wx = px - ax, wy = py - ay;
    var len2 = vx * vx + vy * vy;
    var t = len2 > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2)) : 0;
    var dx = px - (ax + t * vx);
    var dy = py - (ay + t * vy);
    return Math.sqrt(dx * dx + dy * dy);
}

function sdRoundedBox(px, py, hx, hy, r) {
    var qx = Math.abs(px) - (hx - r);
    var qy = Math.abs(py) - (hy - r);
    var ox = Math.max(qx, 0);
    var oy = Math.max(qy, 0);
    return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderSupersampled(w, h, sampleFn) {
    var buf = Buffer.alloc(w * h * 4);
    var sub = 4;
    var inv = 1 / (sub * sub);
    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var r = 0, g = 0, b = 0, a = 0;
            for (var sy = 0; sy < sub; sy++) {
                for (var sx = 0; sx < sub; sx++) {
                    var c = sampleFn(x + (sx + 0.5) / sub, y + (sy + 0.5) / sub);
                    r += c[0] * c[3];
                    g += c[1] * c[3];
                    b += c[2] * c[3];
                    a += c[3];
                }
            }
            var outA = a * inv;
            var idx = (y * w + x) * 4;
            if (outA > 0.001) {
                buf[idx] = Math.round(r / a);
                buf[idx + 1] = Math.round(g / a);
                buf[idx + 2] = Math.round(b / a);
                buf[idx + 3] = Math.round(outA * 255);
            }
        }
    }
    return encodePNG(w, h, buf);
}

/**
 * 140x140 app icon (108x108 curved badge): minimalist dashcam camera body + cyan lens +
 * upward wireless share arrow in the top-right corner.
 */
function generateAppIcon() {
    var W = 140, H = 140;
    var clear = [0, 0, 0, 0];
    var bg = [18, 26, 38, 1];
    var border = [52, 76, 104, 1];
    var bodyCol = [232, 240, 248, 1];
    var lensBg = [24, 38, 56, 1];
    var cyan = [56, 189, 248, 1];
    var recRed = [239, 68, 68, 1];

    return renderSupersampled(W, H, function (x, y) {
        var cx = x - 70;
        var cy = y - 70;

        var boxD = sdRoundedBox(cx, cy, 54, 54, 26);
        if (boxD > 0) return clear;
        if (boxD > -2.4) return border;

        // Upward-right share arrow in upper right (shifted slightly up-right)
        var arrStroke = 3.2;
        var a1 = distSegment(cx, cy, 14, -18, 30, -34);
        var a2 = distSegment(cx, cy, 30, -34, 18, -34);
        var a3 = distSegment(cx, cy, 30, -34, 30, -22);
        if (Math.min(a1, a2, a3) <= arrStroke) return cyan;

        // Dashcam body (lower-left centered rounded box)
        var bx = cx + 4;
        var by = cy - 8;
        var camD = sdRoundedBox(bx, by, 30, 21, 7);
        if (camD <= 0) {
            // Recording dot in top-left of camera body
            var dotD = Math.sqrt((bx + 20) * (bx + 20) + (by + 12) * (by + 12));
            if (dotD <= 3.6) return recRed;

            // Camera lens ring
            var lr = Math.sqrt((bx - 2) * (bx - 2) + (by - 1) * (by - 1));
            if (lr <= 13.5) {
                if (lr >= 9.5) return lensBg;
                if (lr >= 5.2) return cyan;
                return lensBg;
            }
            return bodyCol;
        }

        return bg;
    });
}

/**
 * 63x54 native BMW playback toolbar icon: Send (upward tray + arrow).
 */
function generateSendToolbarIcon() {
    var W = 63, H = 54;
    var clear = [0, 0, 0, 0];
    var fg = [238, 242, 246, 1];

    return renderSupersampled(W, H, function (x, y) {
        var cx = x - W / 2;
        var cy = y - H / 2;
        var sw = 1.9;

        // Upward arrow
        var stem = distSegment(cx, cy, 0, 6, 0, -13);
        var headL = distSegment(cx, cy, 0, -13, -8.5, -4.5);
        var headR = distSegment(cx, cy, 0, -13, 8.5, -4.5);
        // Bottom tray U-bracket
        var trayL = distSegment(cx, cy, -13, 4, -13, 13);
        var trayB = distSegment(cx, cy, -13, 13, 13, 13);
        var trayR = distSegment(cx, cy, 13, 4, 13, 13);

        var d = Math.min(stem, headL, headR, trayL, trayB, trayR);
        return d <= sw ? fg : clear;
    });
}

/**
 * 63x54 native BMW playback toolbar icon: Delete (clean minimalist trash can).
 */
function generateDeleteToolbarIcon() {
    var W = 63, H = 54;
    var clear = [0, 0, 0, 0];
    var fg = [238, 242, 246, 1];

    return renderSupersampled(W, H, function (x, y) {
        var cx = x - W / 2;
        var cy = y - H / 2;
        var sw = 1.8;

        // Lid bar + top handle
        var lid = distSegment(cx, cy, -13, -9, 13, -9);
        var hTop = distSegment(cx, cy, -5, -13.5, 5, -13.5);
        var hL = distSegment(cx, cy, -5, -13.5, -5, -9);
        var hR = distSegment(cx, cy, 5, -13.5, 5, -9);

        // Bin outline
        var bL = distSegment(cx, cy, -10, -9, -8.5, 13.5);
        var bR = distSegment(cx, cy, 10, -9, 8.5, 13.5);
        var bB = distSegment(cx, cy, -8.5, 13.5, 8.5, 13.5);

        // Two vertical interior lines
        var v1 = distSegment(cx, cy, -3.5, -3.5, -3.2, 8.5);
        var v2 = distSegment(cx, cy, 3.5, -3.5, 3.2, 8.5);

        var d = Math.min(lid, hTop, hL, hR, bL, bR, bB, v1, v2);
        return d <= sw ? fg : clear;
    });
}

function main() {
    var appDir = path.resolve(__dirname, '..', 'apps', 'dashcam_sender');
    var tbDir = path.join(appDir, 'toolbar_icons');
    if (!fs.existsSync(tbDir)) fs.mkdirSync(tbDir);

    fs.writeFileSync(path.join(appDir, 'icon.png'), generateAppIcon());
    fs.writeFileSync(path.join(tbDir, 'tb_send.png'), generateSendToolbarIcon());
    fs.writeFileSync(path.join(tbDir, 'tb_delete.png'), generateDeleteToolbarIcon());
    console.log('Generated app icon and playback toolbar icons.');
}

if (require.main === module) {
    main();
}
