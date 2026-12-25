'use strict';
/**
 * main.js - Dashcam Sender entry point for BMW iDrive 7 (MGU OAP).
 *
 * Strictly on-demand (startType: "manually"). Zero background processes when closed.
 * Subscribes to VehicleCondition to cleanly stop playback and wireless transfers at sleep.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */
var mgu = require('./kit/mgu');
var localsend = require('./mgu_localsend_client');
var i18n = require('./i18n');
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

        var cliLanguage = i18n.parseCliLanguage(process.argv);

        var ctrl = new DashcamUIController({
            ui: ui,
            settings: settings,
            player: player,
            localsend: localsend,
            cliLanguage: cliLanguage,
            dataDir: ctx.dataDir || '',
            tmpDir: '/tmp',
            log: log,
            version: (ctx.spec && ctx.spec.version) || '0.1.6'
        });

        ctrl.init();

        var vcSub = null;
        var hmiLangSub = null;
        var hmiLangSub2 = null;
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

            signals.watch('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'HMI_CID', {
                currentDisplayLanguage: function (v) {
                    ctrl.setDetectedLanguage('hmicontext', v);
                }
            }, log).then(function (sub) {
                hmiLangSub = sub;
            }).catch(function () {});

            signals.watch('de.bmw.infotainment.hmi.hmicontext2.HMIContext2', '1', {
                currentDisplayLanguage: function (v) {
                    ctrl.setDetectedLanguage('hmicontext2', v);
                }
            }, log).then(function (sub) {
                hmiLangSub2 = sub;
            }).catch(function () {});
        }

        return {
            stop: function () {
                try { if (vcSub && typeof vcSub.shutdown === 'function') vcSub.shutdown(); } catch (e) {}
                try { if (hmiLangSub && typeof hmiLangSub.shutdown === 'function') hmiLangSub.shutdown(); } catch (e) {}
                try { if (hmiLangSub2 && typeof hmiLangSub2.shutdown === 'function') hmiLangSub2.shutdown(); } catch (e) {}
                try { ctrl.shutdown(); } catch (e) {}
            }
        };
    }
});
