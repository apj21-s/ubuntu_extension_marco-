// Voice Typing
// Hold Super+Alt+V and speak. Release Super: the speech is turned into text
// on this laptop (voice-typed service) and pasted into the focused app.
// The clipboard is put back afterwards.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const CLIENT = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'voice-type']);
const POLL_MS = 40;
const MAX_MS = 120000;  // stop recording after 2 minutes no matter what
const ANY_MOD = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK;
// Terminals paste with Ctrl+Shift+V.
const TERMINALS = ['gnome-terminal-server', 'org.gnome.terminal', 'org.gnome.ptyxis',
    'org.gnome.console', 'kgx', 'kitty', 'alacritty', 'com.mitchellh.ghostty',
    'ghostty', 'org.wezfurlong.wezterm', 'tilix', 'terminator', 'foot', 'xterm',
    'konsole', 'code', 'code-url-handler'];

function run(arg) {
    return new Promise((resolve, reject) => {
        const p = Gio.Subprocess.new(['python3', '-I', CLIENT, arg],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        p.communicate_utf8_async(null, null, (proc, res) => {
            try {
                const [, out] = proc.communicate_utf8_finish(res);
                resolve((out ?? '').trim());
            } catch (e) {
                reject(e);
            }
        });
    });
}

export default class VoiceTypeExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._recording = false;
        this._busy = false;
        this._pollId = 0;
        this._pill = null;
        const seat = Clutter.get_default_backend().get_default_seat();
        this._kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        Main.wm.addKeybinding('hold-to-talk', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, Shell.ActionMode.NORMAL,
            () => this._begin());
    }

    disable() {
        Main.wm.removeKeybinding('hold-to-talk');
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._pollId = 0;
        if (this._recording)
            run('cancel').catch(() => {});
        this._recording = false;
        this._hidePill();
        this._kbd = null;
        this._settings = null;
    }

    async _begin() {
        if (this._recording || this._busy)
            return;
        this._target = global.display.focus_window;
        const r = await run('start').catch(e => `ERR ${e.message}`);
        if (r !== 'ok') {
            Main.notify('Voice typing', r.replace(/^ERR /, ''));
            return;
        }
        this._recording = true;
        this._startedAt = GLib.get_monotonic_time();
        this._showPill('Listening… release Super to type', true);
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            const [, , mods] = global.get_pointer();
            const long = GLib.get_monotonic_time() - this._startedAt > MAX_MS * 1000;
            if ((mods & Clutter.ModifierType.MOD4_MASK) && !long)
                return GLib.SOURCE_CONTINUE;
            this._pollId = 0;
            this._finish().catch(e => console.warn(`voice-type: ${e}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _finish() {
        this._recording = false;
        this._busy = true;
        this._showPill('Typing…', false);
        let text = '';
        try {
            text = await run('stop');
        } finally {
            this._busy = false;
            this._hidePill();
        }
        if (text.startsWith('ERR')) {
            Main.notify('Voice typing', text.slice(4));
            return;
        }
        if (!text)
            return;  // nothing heard
        if (this._target && global.display.focus_window !== this._target)
            this._target.activate(global.get_current_time());
        await this._paste(text);
    }

    async _paste(text) {
        // Wait until Super/Alt/Ctrl/Shift are physically up, or they'd mix in.
        for (let i = 0; i < 50; i++) {
            const [, , mods] = global.get_pointer();
            if (!(mods & ANY_MOD))
                break;
            await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => r()));
        }
        const cb = St.Clipboard.get_default();
        const old = await new Promise(r =>
            cb.get_text(St.ClipboardType.CLIPBOARD, (_c, t) => r(t)));
        cb.set_text(St.ClipboardType.CLIPBOARD, text);

        const wmClass = (this._target?.get_wm_class() ?? '').toLowerCase();
        const terminal = TERMINALS.some(t => wmClass === t || wmClass.includes(t));
        const t0 = GLib.get_monotonic_time();
        const key = (k, down, dt) => this._kbd.notify_keyval(t0 + dt,
            k, down ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => r()));
        key(Clutter.KEY_Control_L, true, 0);
        if (terminal)
            key(Clutter.KEY_Shift_L, true, 1);
        key(Clutter.KEY_v, true, 2);
        key(Clutter.KEY_v, false, 3);
        if (terminal)
            key(Clutter.KEY_Shift_L, false, 4);
        key(Clutter.KEY_Control_L, false, 5);

        // Put the old clipboard back once the app has pasted.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            if (old !== null)
                cb.set_text(St.ClipboardType.CLIPBOARD, old);
            return GLib.SOURCE_REMOVE;
        });
    }

    _showPill(text, pulse) {
        this._hidePill();
        const m = Main.layoutManager.primaryMonitor;
        const pill = new St.BoxLayout({
            reactive: false, opacity: 0,
            style: 'background-color: rgba(18, 9, 13, 0.94); border-radius: 999px;' +
                ' border: 1px solid rgba(220, 20, 60, 0.55); padding: 8px 18px 8px 14px; spacing: 10px;',
        });
        const dot = new St.Widget({
            width: 10, height: 10, y_align: Clutter.ActorAlign.CENTER,
            style: `border-radius: 5px; background-color: ${pulse ? '#dc143c' : '#b9a5ab'};`,
        });
        pill.add_child(dot);
        pill.add_child(new St.Label({
            text, y_align: Clutter.ActorAlign.CENTER,
            style: 'color: #f3e9ec; font-size: 14px;',
        }));
        Main.uiGroup.add_child(pill);
        const [, w] = pill.get_preferred_width(-1);
        pill.set_position(m.x + Math.round((m.width - w) / 2), m.y + Main.panel.height + 14);
        pill.ease({opacity: 255, duration: 150});
        if (pulse) {
            const beat = () => dot.ease({
                opacity: dot.opacity > 128 ? 70 : 255, duration: 600,
                onComplete: () => this._pill === pill && beat(),
            });
            beat();
        }
        this._pill = pill;
    }

    _hidePill() {
        const p = this._pill;
        this._pill = null;
        p?.destroy();
    }
}
