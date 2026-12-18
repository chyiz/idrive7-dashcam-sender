'use strict';
/**
 * main.js - Dashcam Sender entry point for BMW iDrive 7 (MGU OAP).
 *
 * Strictly on-demand (startType: "manually"). Zero background processes when closed.
 * Subscribes to VehicleCondition to cleanly stop playback and wireless transfers at sleep.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var path = require('path');
var mgu = require('./kit/mgu');
var localsend = require('./mgu_localsend_client');
var NativeVideoPlayer = require('./player').NativeVideoPlayer;
var DashcamUIController = require('./ui_controller').DashcamUIController;

var SLEEP_MAP = {
    PARKEN_BN_NIO: 1,
    PARKEN_BN_IO: 2,
    STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3,
    WOHNEN: 5,
    FAHREN: 10
};

function isPowerOffCondition(v) {
    if (v === undefined || v === null) return false;
    var raw = (typeof v === 'object' && v.statusConditionVehicle !== undefined)
        ? v.statusConditionVehicle
        : v;
    var n = typeof raw === 'number' ? raw : SLEEP_MAP[String(raw)];
    return n !== undefined && n <= 3;
}

mgu.run({
    start: function (ctx) {
        var ui = ctx.ui;
        var signals = ctx.signals;
        var settings = ctx.settings;
        var log = ctx.log;

        var player = new NativeVideoPlayer({
            signals: signals,
            log: log
        });

        var ctrl = new DashcamUIController({
            ui: ui,
            settings: settings,
            player: player,
            localsend: localsend,
            tmpDir: ctx.dataDir ? path.join(ctx.dataDir, 'tmp') : '/tmp',
            log: log,
            version: (ctx.spec && ctx.spec.version) || '0.1.3'
        });

        ctrl.init();

        var vcSub = null;
        if (signals && typeof signals.watch === 'function') {
            signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
                VehicleCondition: function (v) {
                    if (isPowerOffCondition(v)) {
                        log.info('VehicleCondition indicates standby/off; stopping playback and transfers');
                        ctrl.onVehicleSleep();
                    }
                }
            }, log).then(function (sub) {
                vcSub = sub;
            }).catch(function () {});
        }

        return {
            stop: function () {
                try { if (vcSub && typeof vcSub.shutdown === 'function') vcSub.shutdown(); } catch (e) {}
                try { ctrl.shutdown(); } catch (e) {}
            }
        };
    }
});
