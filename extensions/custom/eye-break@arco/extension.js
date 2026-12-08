// Smart Eye Breaks (20-20-20)
// After 20 minutes of active screen use, a 20 second "Blink Blink" scene
// plays (see scene.js): two cartoon eyes remind you to blink, look ~20 feet
// away and follow a light. It never blocks input, and Esc or the SKIP
// control ends the break early.
// Waits while: a full-screen window is focused, a video is playing (an app
// is holding an idle inhibitor), or the mic is in use (a call). While
// "Don't sleep mid-job" reports a running job it waits at most 5 minutes.
// Being away from the keyboard for 5+ minutes counts as a break.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {BlinkScene} from './scene.js';

const WORK_S = 20 * 60;          // screen time before a break
const TICK_S = 30;               // how often the timer ticks
const AWAY_MS = 5 * 60 * 1000;   // idle this long = you already rested
const JOB_WAIT_S = 5 * 60;       // max extra wait while a job runs
const MIC_SKIP = ['org.gnome.VolumeControl', 'org.PulseAudio.pavucontrol'];
const OWN_REASONS = ['Stay Awake', 'job-awake'];
const STATE = `${GLib.get_user_runtime_dir()}/job-awake.state`;

export default class EyeBreakExtension extends Extension {
    enable() {
        this._worked = 0;
        this._jobWait = 0;
        this._scene = null;
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_S, () => {
            this._tick().catch(e => console.warn(`eye-break: ${e}`));
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = 0;
        this._scene?.destroy();
        this._scene = null;
    }

    async _tick() {
        if (this._scene)
            return;
        const idleMs = global.backend.get_core_idle_monitor().get_idletime();
        if (idleMs >= AWAY_MS || Main.screenShield?.locked) {
            this._worked = 0;    // away from the screen: that was a break
            this._jobWait = 0;
            return;
        }
        this._worked += TICK_S;
        if (this._worked < WORK_S)
            return;

        if (this._fullscreen() || this._micInUse() || await this._videoPlaying())
            return;             // try again next tick
        if (this._jobRunning() && this._jobWait < JOB_WAIT_S) {
            this._jobWait += TICK_S;
            return;
        }
        this._startBreak();
    }

    _fullscreen() {
        const w = global.display.focus_window;
        return !!w && w.is_fullscreen();
    }

    _micInUse() {
        const c = Volume.getMixerControl();
        return c.get_source_outputs().some(o => !MIC_SKIP.includes(o.get_application_id()));
    }

    _jobRunning() {
        try {
            const [ok, bytes] = GLib.file_get_contents(STATE);
            return ok && new TextDecoder().decode(bytes).startsWith('1');
        } catch {
            return false;
        }
    }

    // Video players and browsers playing video ask GNOME not to go idle (flag 8).
    async _videoPlaying() {
        const bus = Gio.DBus.session;
        const call = (path, iface, method) => bus.call('org.gnome.SessionManager', path,
            iface, method, null, null, Gio.DBusCallFlags.NONE, 1000, null);
        try {
            const [paths] = (await call('/org/gnome/SessionManager',
                'org.gnome.SessionManager', 'GetInhibitors')).deepUnpack();
            for (const p of paths) {
                const I = 'org.gnome.SessionManager.Inhibitor';
                const [flags] = (await call(p, I, 'GetFlags')).deepUnpack();
                const [reason] = (await call(p, I, 'GetReason')).deepUnpack();
                if ((flags & 8) && !OWN_REASONS.some(r => reason.includes(r)))
                    return true;
            }
        } catch (e) {
            console.debug(`eye-break: inhibitor check failed: ${e}`);
        }
        return false;
    }

    _startBreak() {
        this._worked = 0;
        this._jobWait = 0;
        const scene = new BlinkScene(() => {
            if (this._scene === scene)
                this._scene = null;
        });
        this._scene = scene;
        scene.start();
    }
}
