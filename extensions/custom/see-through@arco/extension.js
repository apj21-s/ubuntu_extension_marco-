// See-through Window
// Hold Super+Alt+X: the focused window fades to ~30% and stops catching the
// mouse, so you can read and click whatever is underneath. Release Super to
// bring it back. Super+Shift+Alt+X keeps it see-through until pressed again.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const FADE_MS = 140;
const POLL_MS = 50;

class Ghost {
    constructor(win, opacityPct, onGone) {
        this.win = win;
        this.actor = win.get_compositor_private();
        this.wasAbove = win.is_above();
        this.origOpacity = this.actor.opacity;
        this.saved = new Map(); // actor -> original reactive
        this.onGone = onGone;

        if (!this.wasAbove)
            win.make_above(); // stay on top while you work underneath
        this.actor.ease({
            opacity: Math.round(255 * opacityPct / 100),
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._passThrough();
        this._unmanagedId = win.connect('unmanaged', () => this.onGone(this));
    }

    // Make the window and all its surfaces ignore the pointer. Re-run while
    // active because apps can create new sub-surfaces at any time.
    _passThrough() {
        const walk = a => {
            if (!this.saved.has(a))
                this.saved.set(a, a.reactive);
            a.reactive = false;
            for (const c of a.get_children())
                walk(c);
        };
        walk(this.actor);
    }

    tick() {
        if (this.actor && !this.actor.is_finalized?.())
            this._passThrough();
    }

    restore() {
        if (this._unmanagedId) {
            this.win.disconnect(this._unmanagedId);
            this._unmanagedId = 0;
        }
        try {
            for (const [a, r] of this.saved)
                a.reactive = r;
            this.actor.ease({
                opacity: this.origOpacity,
                duration: FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (!this.wasAbove)
                this.win.unmake_above();
        } catch (e) {
            // Window already gone; nothing to restore.
        }
        this.saved.clear();
    }
}

export default class SeeThroughExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._ghost = null;
        this._held = false;
        this._pollId = 0;

        Main.wm.addKeybinding('hold-see-through', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, Shell.ActionMode.NORMAL,
            () => this._start(true));
        Main.wm.addKeybinding('toggle-see-through', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, Shell.ActionMode.NORMAL,
            () => this._toggle());
    }

    disable() {
        Main.wm.removeKeybinding('hold-see-through');
        Main.wm.removeKeybinding('toggle-see-through');
        this._stop();
        this._settings = null;
    }

    _focused() {
        const w = global.display.focus_window;
        if (!w || w.get_window_type() === Meta.WindowType.DESKTOP)
            return null;
        return w.get_compositor_private() ? w : null;
    }

    _start(held) {
        const w = this._focused();
        if (!w)
            return;
        if (this._ghost?.win === w) {
            this._held = held; // already see-through; just switch mode
        } else {
            this._stop();
            this._ghost = new Ghost(w, this._settings.get_int('opacity'),
                () => this._stop());
            this._held = held;
        }
        if (!this._pollId) {
            this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS,
                () => this._poll());
        }
    }

    _toggle() {
        if (this._ghost && !this._held)
            this._stop();
        else
            this._start(false);
    }

    _poll() {
        if (!this._ghost) {
            this._pollId = 0;
            return GLib.SOURCE_REMOVE;
        }
        if (this._held) {
            const [, , mods] = global.get_pointer();
            if (!(mods & Clutter.ModifierType.MOD4_MASK)) {
                this._pollId = 0; // returning REMOVE below; don't remove twice
                this._stop(); // Super released
                return GLib.SOURCE_REMOVE;
            }
        }
        this._ghost.tick();
        return GLib.SOURCE_CONTINUE;
    }

    _stop() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._ghost?.restore();
        this._ghost = null;
        this._held = false;
    }
}
