// Dropline cards: small floating cards in the bottom-right corner. The Dropline service
// (~/.local/bin/phone-link) decides what deserves a card and sends a finished card over D-Bus
// (title, body, buttons, a key); this extension only draws it. A new card with the same key
// replaces the old one, and the service takes a card back once it is answered elsewhere.
// Close a card with its x button, a swipe to the right, or a middle click.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS = 'io.arco.PhoneLink';
const PATH = '/io/arco/PhoneLink';
const OWN = 'io.arco.DroplineShell';   // the service checks for this name before falling back to notifications
const GAP = 16;
const CARD_W = 360;
const MAX_CARDS = 3;
const SWIPE_CLOSE = 90;                // px dragged to the right that closes a card

// ---------- Quick Settings: Cast phone (scrcpy via ~/.local/bin/phone-cast) ----------
const CAST = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'phone-cast']);
const SHORTCUTS = [
    ['Alt+O', 'Screen off, keep casting'], ['Alt+Shift+O', 'Screen on'],
    ['Alt+H', 'Home'], ['Alt+B', 'Back'], ['Alt+S', 'Recent apps'],
    ['Alt+↑ / ↓', 'Volume'], ['Alt+V', 'Paste the laptop clipboard'], ['Alt+N', 'Notifications'],
    ['Alt+R', 'Rotate'], ['Alt+F', 'Fullscreen'],
];

function casting() {
    try {
        const p = Gio.Subprocess.new(['pgrep', '-f', 'scrcpy -s '], Gio.SubprocessFlags.STDOUT_SILENCE);
        p.wait(null);
        return p.get_successful();
    } catch (e) {
        return false;
    }
}

const CastToggle = GObject.registerClass(
class CastToggle extends QuickSettings.QuickMenuToggle {
    _init() {
        super._init({title: 'Cast phone', iconName: 'phone-symbolic', toggleMode: false});
        this.menu.setHeader('phone-symbolic', 'Cast phone screen', 'Wireless debugging on, same network');
        for (const [keys, what] of SHORTCUTS) {
            const item = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
            const row = new St.BoxLayout({x_expand: true});
            row.add_child(new St.Label({text: keys, style_class: 'dl-key', y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Label({text: what, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            item.label.hide();
            item.add_child(row);
            this.menu.addMenuItem(item);
        }
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Pair a phone', () => this._run(['pair']));
        this.connect('clicked', () => this._toggle());
        this.menu.connect('open-state-changed', (_m, open) => open && this._sync());
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._sync();
            return GLib.SOURCE_CONTINUE;
        });
        this.connect('destroy', () => {
            GLib.source_remove(this._timer);
            this._layer?.destroy();
            this._layer = null;
        });
        this._sync();
    }

    // Float the menu over the tiles like the Hotspot card, instead of pushing the panel off the screen
    makeFloating(qsMenu) {
        const overlay = qsMenu._overlay, grid = qsMenu._grid;
        const card = this.menu.actor;
        if (!overlay || !grid || card.get_parent() !== overlay)
            return;  // unexpected GNOME layout: keep the normal inline menu
        this._layer = new St.Widget({reactive: true, visible: false});
        this._layer.add_constraint(new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.POSITION, source: overlay}));
        this._layer.add_constraint(new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.WIDTH, source: overlay}));
        this._layer.add_constraint(new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.HEIGHT, source: grid}));
        qsMenu.actor.add_child(this._layer);
        for (const c of card.get_constraints())
            card.remove_constraint(c);
        overlay.remove_child(card);
        this._layer.add_child(card);
        card.add_constraint(new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.WIDTH, source: this._layer}));
        this.menu.box.add_style_class_name('dl-float');
        this._grid = grid;
        const closeOutside = (_a, ev) => {
            if (ev.get_source() !== this._layer)
                return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.TOUCH_BEGIN || ev.type() === Clutter.EventType.BUTTON_PRESS) {
                this.menu.close(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        };
        this._layer.connect('button-press-event', closeOutside);
        this._layer.connect('touch-event', closeOutside);
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._layer.show();
                this._placeCard();
            }
        });
        this.menu.connect('menu-closed', () => this._layer.hide());
    }

    _placeCard() {
        if (!this._layer)
            return;
        // start level with the tile, slide up only as far as needed to stay on screen
        const card = this.menu.actor;
        const [, cardH] = this.menu.box.get_preferred_height(this._layer.width);
        const [, gy] = this._grid.get_transformed_position();
        const m = Main.layoutManager.findMonitorForActor(this) ?? Main.layoutManager.primaryMonitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const bottom = m ? m.y + m.height - gy - 12 * scale : this._grid.height;
        card.set_position(0, Math.round(Math.max(0, Math.min(this.y, bottom - cardH))));
    }

    _sync() {
        const on = casting();
        this.checked = on;
        this.subtitle = on ? 'Casting' : null;
    }

    _run(args) {
        try {
            Gio.Subprocess.new([CAST, ...args], Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notifyError('Cast phone', e.message);
        }
    }

    _toggle() {
        if (casting()) {
            try {
                Gio.Subprocess.new(['pkill', '-f', 'scrcpy -s '], Gio.SubprocessFlags.NONE);
            } catch (e) {}
        } else {
            Main.panel.closeQuickSettings?.();
            this._run([]);
            this.subtitle = 'Connecting…';
        }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }
});

const CastIndicator = GObject.registerClass(
class CastIndicator extends QuickSettings.SystemIndicator {
    _init() {
        super._init();
        this.quickSettingsItems.push(new CastToggle());
    }
});

export default class DroplineExtension extends Extension {
    enable() {
        this._cast = new CastIndicator();
        const qs = Main.panel.statusArea.quickSettings;
        qs.addExternalIndicator(this._cast);
        this._cast.quickSettingsItems[0].makeFloating(qs.menu);
        this._stack = new St.BoxLayout({style_class: 'dl-stack', orientation: Clutter.Orientation.VERTICAL});
        Main.layoutManager.addTopChrome(this._stack);
        this._stack.connect('notify::height', () => this._place());
        this._place();
        this._monId = Main.layoutManager.connect('monitors-changed', () => this._place());
        this._ownId = Gio.bus_own_name(Gio.BusType.SESSION, OWN, Gio.BusNameOwnerFlags.NONE, null, null, null);
        this._cards = new Map();   // key -> card
        this._sigIds = [
            Gio.DBus.session.signal_subscribe(null, BUS, 'Card', PATH, null, Gio.DBusSignalFlags.NONE,
                (_c, _s, _p, _i, _n, params) => {
                    try {
                        this._fromSpec(JSON.parse(params.deep_unpack()[0]));
                    } catch (e) {
                        console.error(`dropline: bad card: ${e.message}`);
                    }
                }),
            Gio.DBus.session.signal_subscribe(null, BUS, 'Uncard', PATH, null, Gio.DBusSignalFlags.NONE,
                (_c, _s, _p, _i, _n, params) => {
                    const card = this._cards.get(params.deep_unpack()[0]);
                    if (card)
                        this._dismiss(card);
                }),
        ];
    }

    disable() {
        this._cast.quickSettingsItems.forEach(i => i.destroy());
        this._cast.destroy();
        this._cast = null;
        this._sigIds.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        Gio.bus_unown_name(this._ownId);
        Main.layoutManager.disconnect(this._monId);
        this._cards.clear();
        this._stack.destroy();
        this._stack = null;
    }

    // bottom-right of the work area (above the dock when it is pinned), growing upward
    _place() {
        const i = Main.layoutManager.primaryIndex;
        const wa = Main.layoutManager.getWorkAreaForMonitor(i);
        if (!wa || !this._stack)
            return;
        this._stack.set_position(wa.x + wa.width - CARD_W - GAP, wa.y + wa.height - this._stack.height - GAP);
    }

    _call(method, params) {
        Gio.DBus.session.call(BUS, PATH, BUS, method, params, null, Gio.DBusCallFlags.NONE, 5000, null, null);
    }

    _fromSpec(spec) {
        const old = this._cards.get(spec.key);
        if (old)
            this._dismiss(old, true);
        const actions = (spec.actions || []).map(a => [a.label, a.primary, () => this._call(a.method,
            a.sig ? new GLib.Variant(a.sig, a.args) : null)]);
        const card = this._show(spec.title, spec.body || '', spec.timeout || 5, actions, spec.thumb || null);
        card._key = spec.key;
        this._cards.set(spec.key, card);
        const live = this._stack.get_children().filter(c => !c._gone);
        for (const c of live.slice(0, Math.max(0, live.length - MAX_CARDS)))   // never a wall of cards
            this._dismiss(c, true);
    }

    _show(title, body, timeout, actions, thumb) {
        const card = new St.BoxLayout({style_class: 'dl-card', reactive: true, track_hover: true, opacity: 0, translation_x: 40});
        card.set_width(CARD_W);
        if (thumb) {
            const pic = new St.Widget({style_class: 'dl-thumb', y_align: Clutter.ActorAlign.START});
            pic.set_style(`background-image: url("file://${thumb.replace(/"/g, '%22')}"); background-size: cover;`);
            card.add_child(pic);
        } else {
            card.add_child(new St.Icon({style_class: 'dl-icon', y_align: Clutter.ActorAlign.START,
                gicon: Gio.FileIcon.new(Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'icons', 'phone-link.png'])))}));
        }
        const col = new St.BoxLayout({style_class: 'dl-text', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const t = new St.Label({text: title, style_class: 'dl-title'});
        t.clutter_text.ellipsize = 3;
        col.add_child(t);
        if (body) {
            const b = new St.Label({text: body, style_class: 'dl-body'});
            b.clutter_text.ellipsize = 3;
            col.add_child(b);
        }
        if (actions.length) {
            const row = new St.BoxLayout({style_class: 'dl-actions'});
            for (const [label, primary, fn] of actions) {
                const btn = new St.Button({label, style_class: `dl-btn${primary ? ' dl-primary' : ''}`, can_focus: true});
                btn.connect('clicked', () => {
                    fn();
                    this._dismiss(card);
                });
                row.add_child(btn);
            }
            col.add_child(row);
        }
        card.add_child(col);
        const close = new St.Button({style_class: 'dl-close', can_focus: true, y_align: Clutter.ActorAlign.START,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12})});
        close.connect('clicked', () => this._dismiss(card));
        card.add_child(close);
        this._swipe(card);

        this._stack.add_child(card);
        card.ease({opacity: 255, translation_x: 0, duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        let left = timeout * 1000;
        const tick = 250;
        card._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, tick, () => {
            if (!card.hover)   // stays while the pointer rests on it
                left -= tick;
            if (left > 0)
                return GLib.SOURCE_CONTINUE;
            card._timer = 0;
            this._dismiss(card);
            return GLib.SOURCE_REMOVE;
        });
        card.connect('destroy', () => {
            if (card._timer)
                GLib.source_remove(card._timer);
            card._timer = 0;
        });
        return card;
    }

    // drag to the right to throw a card away; middle click closes it too
    _swipe(card) {
        card.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 2) {
                this._dismiss(card);
                return Clutter.EVENT_STOP;
            }
            if (ev.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            card._dragX = ev.get_coords()[0];
            return Clutter.EVENT_PROPAGATE;
        });
        card.connect('motion-event', (_a, ev) => {
            if (card._dragX === undefined || card._gone)
                return Clutter.EVENT_PROPAGATE;
            const dx = Math.max(0, ev.get_coords()[0] - card._dragX);
            card.translation_x = dx;
            card.opacity = Math.max(60, 255 - dx * 1.6);
            return Clutter.EVENT_PROPAGATE;
        });
        card.connect('button-release-event', () => {
            if (card._dragX === undefined)
                return Clutter.EVENT_PROPAGATE;
            card._dragX = undefined;
            if (card.translation_x > SWIPE_CLOSE)
                this._dismiss(card);
            else if (!card._gone)
                card.ease({translation_x: 0, opacity: 255, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return Clutter.EVENT_PROPAGATE;
        });
        card.connect('leave-event', () => {
            if (card._dragX !== undefined && card.translation_x > SWIPE_CLOSE) {
                card._dragX = undefined;
                this._dismiss(card);
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _dismiss(card, quick = false) {
        if (!card || card._gone)
            return;
        card._gone = true;
        if (card._key && this._cards.get(card._key) === card)
            this._cards.delete(card._key);
        if (quick) {
            card.destroy();
            return;
        }
        card.ease({opacity: 0, translation_x: CARD_W / 2, duration: 180, mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => card.destroy()});
    }
}
