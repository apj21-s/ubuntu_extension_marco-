// "Blink Blink": the 20 s eye-break scene.
// Two cartoon eyes host a short motion piece: a red light streak zips in, the
// eyes pop open and blink ("BLINK BLINK"), look far away at a light-painted
// ridge 20 ft out, follow a light orb around the screen (an eye exercise),
// squeeze shut, count 3-2-1, wink, then squash into the horizon and leave.
// Clicks pass through everything except the SKIP control; Esc also skips.

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const BREAK = 20;                       // seconds
const TAU = Math.PI * 2;
const BLINK_PAIRS = [1.05, 5.9, 10.9, 16.25];  // "blink, blink" moments
const WINK = 19.45;
const MOUNT = [[0, 0], [.10, -.25], [.17, -.18], [.27, -.62], [.36, -.48], [.44, -.86], [.53, -1],
    [.60, -.70], [.70, -.76], [.80, -.38], [.90, -.30], [1, 0]];
const AM = Clutter.AnimationMode;

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, k) => a + (b - a) * k;
const easeIn = x => x * x * x;
const easeOut = x => 1 - Math.pow(1 - x, 3);
const easeOutExpo = x => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));
const easeInOut = x => (x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

class Spring {
    constructor(x, k = 170, c = 16) {
        this.x = x; this.v = 0; this.t = x; this.k = k; this.c = c;
    }

    step(dt) {
        const a = this.k * (this.t - this.x) - this.c * this.v;
        this.v += a * dt;
        this.x += this.v * dt;
    }

    kick(v) {
        this.v += v;
    }
}

// ---------- small Cairo helpers ----------
function rgba(cr, r, g, b, a) {
    cr.setSourceRGBA(r / 255, g / 255, b / 255, a);
}

function ellipse(cr, cx, cy, rx, ry, a0 = 0, a1 = TAU) {
    cr.save();
    cr.translate(cx, cy);
    cr.scale(Math.max(rx, .01), Math.max(ry, .01));
    cr.newSubPath();
    cr.arc(0, 0, 1, a0, a1);
    cr.restore();
}

function circle(cr, x, y, r) {
    cr.newSubPath();
    cr.arc(x, y, Math.max(r, .01), 0, TAU);
}

// quadratic bezier from (x0, y0) via (qx, qy) to (x, y)
function quad(cr, x0, y0, qx, qy, x, y) {
    cr.curveTo(x0 + 2 / 3 * (qx - x0), y0 + 2 / 3 * (qy - y0),
        x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), x, y);
}

let _grain = null;
function grain() {
    if (_grain)
        return _grain;
    const n = 256;
    const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, n, n);
    const cr = new Cairo.Context(surf);
    for (let i = 0; i < 9000; i++) {
        const v = Math.random() < .5 ? 1 : 0;
        cr.setSourceRGBA(v, v, v, .5 + Math.random() * .5);
        cr.rectangle(Math.floor(Math.random() * n), Math.floor(Math.random() * n), 1, 1);
        cr.fill();
    }
    cr.$dispose();
    _grain = new Cairo.SurfacePattern(surf);
    _grain.setExtend(Cairo.Extend.REPEAT);
    return _grain;
}

// Warm dusk backdrop from the wallpaper, plus fine static grain.
function paintBackdrop(area) {
    const cr = area.get_context();
    const [, h] = area.get_surface_size();
    const g = new Cairo.LinearGradient(0, 0, 0, h);
    g.addColorStopRGBA(0, 30 / 255, 24 / 255, 21 / 255, .94);
    g.addColorStopRGBA(.62, 20 / 255, 17 / 255, 16 / 255, .94);
    g.addColorStopRGBA(1, 12 / 255, 10 / 255, 9 / 255, .96);
    cr.setSource(g);
    cr.paint();
    try {
        cr.setSource(grain());
        cr.paintWithAlpha(.035);
    } catch (e) {
        console.debug(`eye-break: grain skipped: ${e}`);
    }
    cr.$dispose();
}

function letter(ch, size, color, weight = 800) {
    const l = new St.Label({
        text: ch,
        style: `font-family: "Ubuntu Sans"; font-size: ${size.toFixed(1)}px; font-weight: ${weight};` +
            ` letter-spacing: ${(size * .32).toFixed(1)}px; color: ${color};`,
    });
    l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return l;
}

export class BlinkScene {
    constructor(onDone, {offset = 0} = {}) {
        this._onDone = onDone;
        this._offset = offset;          // seconds to start into the timeline (testing)
        this._overlays = [];
        this._cues = [];                // [{at, fn}], in scene seconds
        this._once = new Set();
        this._caption = null;
        this._transient = [];
        this._ending = false;
        this._done = false;
        this._endAt = 0;
    }

    // ---------- lifecycle ----------
    start() {
        const prim = Main.layoutManager.primaryMonitor;
        for (const m of Main.layoutManager.monitors) {
            const o = new St.Widget({reactive: false, opacity: 0,
                x: m.x, y: m.y, width: m.width, height: m.height});
            Main.uiGroup.add_child(o);
            const bg = new St.DrawingArea({width: m.width, height: m.height});
            bg.connect('repaint', a => paintBackdrop(a));
            o.add_child(bg);
            o.ease({opacity: 255, duration: this._offset ? 0 : 400, mode: AM.EASE_OUT_QUAD});
            this._overlays.push(o);
            if (m === prim)
                this._build(o, m);
        }
        this._grabEscape();

        this._t0 = GLib.get_monotonic_time() - this._offset * 1e6;
        this._last = GLib.get_monotonic_time();
        this._timeline = new Clutter.Timeline({actor: this._root, duration: 120000});
        this._timeline.connect('new-frame', () => {
            try {
                this._frame();
            } catch (e) {
                console.warn(`eye-break: frame failed: ${e}\n${e.stack}`);
                this.destroy();
            }
        });
        this._timeline.start();
    }

    // Skip / Esc: eyes squash into the horizon, line zips off, fade out.
    end() {
        if (this._ending || this._done)
            return;
        this._ending = true;
        this._endAt = this._now();
        this._hoverSkip = false;
        this._clearText();
    }

    destroy() {
        if (this._timeline) {
            this._timeline.stop();
            this._timeline = null;
        }
        this._releaseEscape();
        for (const o of this._overlays)
            o.destroy();
        this._overlays = [];
        this._root = null;
        if (!this._done) {
            this._done = true;
            this._onDone?.();
        }
    }

    _finish() {
        this._done = true;
        this._releaseEscape();
        if (this._timeline) {
            this._timeline.stop();
            this._timeline = null;
        }
        const list = this._overlays;
        this._overlays = [];
        this._root = null;
        for (const o of list) {
            o.ease({opacity: 0, duration: 350, mode: AM.EASE_IN_QUAD,
                onComplete: () => o.destroy()});
        }
        this._onDone?.();
    }

    _now() {
        return (GLib.get_monotonic_time() - this._t0) / 1e6;
    }

    _after(sec, fn) {
        this._cues.push({at: this._now() + sec, fn});
    }

    _onceAt(key, fn) {
        if (this._once.has(key))
            return;
        this._once.add(key);
        fn();
    }

    // ---------- Esc ----------
    _grabEscape() {
        const action = global.display.grab_accelerator('Escape', Meta.KeyBindingFlags.NONE);
        if (action === Meta.KeyBindingAction.NONE)
            return;
        this._escAction = action;
        this._escName = Meta.external_binding_name_for_action(action);
        Main.wm.allowKeybinding(this._escName, Shell.ActionMode.ALL);
        this._escId = global.display.connect('accelerator-activated', (d, a) => {
            if (a === this._escAction)
                this.end();
        });
    }

    _releaseEscape() {
        if (this._escId)
            global.display.disconnect(this._escId);
        if (this._escAction) {
            global.display.ungrab_accelerator(this._escAction);
            Main.wm.allowKeybinding(this._escName, Shell.ActionMode.NONE);
        }
        this._escId = 0;
        this._escAction = 0;
        this._escName = null;
    }

    // ---------- build ----------
    _build(o, m) {
        this._root = o;
        this._mon = m;
        const W = this.W = m.width, H = this.H = m.height;
        this.R = Math.min(W, H) * .115;
        this.EY = H * .40;
        this.GAP = this.R * 1.12;
        this.streakY = Math.round(H * .80);
        this.margin = Math.round(W * .07);

        const s = this.S = {
            gx: new Spring(0, 260, 22), gy: new Spring(0, 260, 22),
            pop: new Spring(0, 140, 9), sq: new Spring(1, 320, 12),
            brow: new Spring(0, 200, 12), tilt: new Spring(0, 180, 14),
            pupil: new Spring(1, 200, 14), happy: new Spring(0, 220, 18),
            squeeze: new Spring(0, 260, 18), lean: new Spring(0, 150, 11),
            blinks: [], trail: [], sparks: [],
            motes: Array.from({length: 46}, () => ({x: Math.random(), y: Math.random(),
                z: .3 + Math.random() * .7, p: Math.random() * TAU})),
        };
        this._springs = [s.gx, s.gy, s.pop, s.sq, s.brow, s.tilt, s.pupil, s.happy, s.squeeze, s.lean];
        if (this._offset) {
            s.pop.x = s.pop.t = 1;
        }
        this._mouse = {x: -1, y: -1, at: -1e9};

        this._fx = new St.DrawingArea({width: W, height: H});
        this._fx.connect('repaint', a => this._paint(a));
        o.add_child(this._fx);

        this._ft = new St.Label({text: '0 FT', style_class: 'eb-tag', opacity: 0});
        o.add_child(this._ft);

        this._count = new St.Label({text: `${BREAK}`, style_class: 'eb-count'});
        this._count.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        o.add_child(this._count);
        const place = () => this._count.set_position(W - this.margin - this._count.width, this.streakY - 50);
        this._count.connect('notify::width', place);
        place();
        this._shown = BREAK;

        const skip = this._skip = this._buildSkip();
        o.add_child(skip);
        skip.set_position(this.margin, this.streakY + 22);
        skip.ease({opacity: 255, duration: 300, delay: 1500, mode: AM.EASE_OUT_QUAD});
    }

    _buildSkip() {
        const row = new St.BoxLayout({style_class: 'eb-skip-row'});
        row.add_child(new St.Label({text: 'ESC', style_class: 'eb-key',
            y_align: Clutter.ActorAlign.CENTER}));
        const words = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER});
        const txt = new St.Label({text: 'SKIP', style_class: 'eb-skip-text'});
        txt.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        words.add_child(txt);
        const line = new St.Widget({style_class: 'eb-skip-line', x_expand: true});
        line.set_pivot_point(0, .5);
        line.scale_x = 0;
        words.add_child(line);
        row.add_child(words);

        const btn = new St.Button({style_class: 'eb-skip', child: row, opacity: 0,
            reactive: true, track_hover: true, can_focus: true});
        btn.connect('notify::hover', () => {
            this._hoverSkip = btn.hover && !this._ending;
            line.remove_all_transitions();
            line.ease({scale_x: btn.hover ? 1 : 0, duration: 160, mode: AM.EASE_OUT_QUAD});
        });
        btn.connect('clicked', () => this.end());
        return btn;
    }

    // ---------- kinetic type ----------
    _say(words, {size, y, stagger = 34, accent = -1, delays = null}) {
        this._unsay();
        const row = new St.BoxLayout();
        const wordActors = [];
        words.forEach((w, wi) => {
            const wb = new St.BoxLayout({style: `margin: 0 ${(size * .45).toFixed(1)}px;`});
            wb.set_pivot_point(.5, .7);
            [...w].forEach((ch, i) => {
                const l = letter(ch, size, wi === accent ? '#ff2d55' : '#f5eee6');
                const r = Math.random() * 50 - 25;
                l._r = r;
                l.set_pivot_point(.5, .5);
                l.opacity = 0;
                l.translation_y = 46;
                l.rotation_angle_z = r;
                l.set_scale(.2, .2);
                const delay = (delays ? delays[wi] : wi * 140) + i * stagger;
                l.ease({translation_y: 0, rotation_angle_z: 0, scale_x: 1, scale_y: 1,
                    duration: 560, delay, mode: AM.EASE_OUT_BACK});
                l.ease({opacity: 255, duration: 330, delay, mode: AM.EASE_OUT_QUAD});
                wb.add_child(l);
            });
            row.add_child(wb);
            wordActors.push(wb);
        });
        this._root.add_child(row);
        const [, nw] = row.get_preferred_width(-1);
        row.set_position(Math.round((this.W - nw) / 2), Math.round(y));
        this._caption = {row, words: wordActors, shake: false};
        return this._caption;
    }

    _unsay(cap = this._caption) {
        if (!cap || cap.leaving || cap.dead)
            return;
        cap.leaving = true;
        cap.shake = false;
        if (this._caption === cap)
            this._caption = null;
        let i = 0;
        for (const wb of cap.words) {
            for (const l of wb.get_children()) {
                l.remove_all_transitions();
                l.ease({opacity: 0, translation_y: -34, rotation_angle_z: l._r, scale_x: .6, scale_y: .6,
                    duration: 380, delay: i++ * 18, mode: AM.EASE_IN_CUBIC});
            }
        }
        this._after(.4 + i * .018, () => {
            if (!cap.dead) {
                cap.dead = true;
                cap.row.destroy();
            }
        });
    }

    _squish(cap, wi) {
        const wb = cap?.words[wi];
        if (!wb || cap.leaving)
            return;
        wb.remove_all_transitions();
        wb.ease({scale_x: 1.25, scale_y: .12, duration: 108, mode: AM.EASE_OUT_QUAD,
            onComplete: () => wb.ease({scale_x: 1, scale_y: 1, duration: 252, mode: AM.EASE_OUT_BACK})});
    }

    _slam(n) {
        const l = letter(`${n}`, this.R * 1.3, '#f5eee6', 200);
        l.set_pivot_point(.5, .5);
        l.opacity = 0;
        l.set_scale(2.6, 2.6);
        this._root.add_child(l);
        const [, nw] = l.get_preferred_width(-1);
        l.set_position(Math.round((this.W - nw) / 2), Math.round(this.EY + this.R * 1.25));
        l.ease({scale_x: 1, scale_y: 1, duration: 300, mode: AM.EASE_OUT_BACK});
        l.ease({opacity: 255, duration: 200, mode: AM.EASE_OUT_QUAD,
            onComplete: () => l.ease({opacity: 0, scale_x: .9, scale_y: .9, duration: 400,
                delay: 100, mode: AM.EASE_IN_QUAD})});
        this._transient.push(l);
        this._after(.85, () => {
            l.destroy();
            this._transient = this._transient.filter(x => x !== l);
        });
    }

    _clearText() {
        if (this._caption) {
            this._caption.leaving = true;
            this._caption.dead = true;
            this._caption.row.destroy();
            this._caption = null;
        }
        this._transient.forEach(a => a.destroy());
        this._transient = [];
        this._ft.opacity = 0;
    }

    // ---------- cue sheet ----------
    _cueSheet(t) {
        const R = this.R, EY = this.EY, S = this.S;
        this._onceAt('pop', () => this._after(.52, () => {
            S.pop.t = 1;
            S.brow.kick(-9);
        }));
        BLINK_PAIRS.forEach((b, i) => {
            if (t < b - .6 || t > b + .5)
                return;
            this._onceAt(`bp${i}`, () => {
                S.blinks.push(b * 1000, b * 1000 + 470);
                const d = b - t;
                this._after(Math.max(0, d - .32), () => {
                    if (this._ending)
                        return;
                    const cap = this._say(['BLINK', 'BLINK'], {size: R * .40, y: EY + R * 1.75, delays: [0, 470]});
                    this._after(.32, () => this._squish(cap, 0));
                    this._after(.79, () => this._squish(cap, 1));
                    this._after(i === BLINK_PAIRS.length - 1 ? 1.15 : 1.9, () => this._unsay(cap));
                });
                const hop = () => {
                    S.sq.kick(2.5);
                    S.brow.kick(-6);
                };
                this._after(Math.max(0, d), hop);
                this._after(Math.max(0, d + .47), hop);
            });
        });
        if (t > 3.3 && t < 3.8) {
            this._onceAt('far', () => {
                const cap = this._say(['LOOK', 'FAR', 'AWAY'], {size: R * .30, y: EY + R * 1.75, accent: 1});
                this._after(1.9, () => this._unsay(cap));
            });
        }
        if (t > 7.7 && t < 8.2) {
            this._onceAt('follow', () => {
                const cap = this._say(['FOLLOW', 'THE', 'LIGHT'], {size: R * .30, y: EY + R * 1.75, accent: 2});
                this._after(2.2, () => this._unsay(cap));
            });
        }
        if (t > 14.45 && t < 14.95) {
            this._onceAt('sq', () => {
                const cap = this._say(['SQUEEZE'], {size: R * .42, y: EY + R * 1.75, stagger: 22});
                this._after(.4, () => (cap.shake = true));
                this._after(1.0, () => this._unsay(cap));
            });
        }
        [17.6, 18.3, 19.0].forEach((at, i) => {
            if (t > at && t < at + .4)
                this._onceAt(`n${i}`, () => this._slam(3 - i));
        });
        if (t > WINK + .2 && t < WINK + .6) {
            this._onceAt('bye', () => this._say(['SEE', 'YOU', 'IN', '20'],
                {size: R * .26, y: EY + R * 1.75, accent: 3, stagger: 26, delays: [0, 90, 180, 300]}));
        }
        if (t > WINK + .7 && t < WINK + 1) {
            this._onceAt('winkpop', () => {
                S.sq.kick(3.2);
                S.brow.kick(-8);
            });
        }
    }

    // ---------- timeline helpers ----------
    _scene(t) {
        if (t < 3.2)
            return 'hello';
        if (t < 7.6)
            return 'far';
        if (t < 14.4)
            return 'follow';
        if (t < 15.9)
            return 'squeeze';
        if (t < BREAK)
            return 'final';
        return 'out';
    }

    // blink: close 80 ms, hold 50, open 210 (asymmetric, like a real one)
    _openness(ms) {
        let o = 1;
        for (const b of this.S.blinks) {
            const d = ms - b;
            if (d < 0 || d > 340)
                continue;
            if (d < 80)
                o = Math.min(o, 1 - easeIn(d / 80));
            else if (d < 130)
                o = 0;
            else
                o = Math.min(o, easeOut((d - 130) / 210));
        }
        return o;
    }

    // wind-up, the left eye snaps shut into an arch, the head tilts into it,
    // the right eye widens with a sparkle, then the eye springs back open.
    _winkState(t) {
        const d = t - WINK;
        if (d < 0 || d > .95 || this._ending)
            return null;
        let open = 1, lean = 0;
        if (d < .14) {
            lean = .035;
        } else if (d < .24) {
            open = 1 - easeIn((d - .14) / .10);
            lean = -.14;
        } else if (d < .70) {
            open = 0;
            lean = -.14;
        } else if (d < .88) {
            open = easeOut((d - .70) / .18);
        }
        return {d, open, lean, hold: d > .2 && d < .76 ? 1 : 0};
    }

    _mountainBox() {
        const w = this.W * .17, h = this.H * .11;
        return {x: this.W * .71, y: this.streakY, w, h};
    }

    _mountainPeak() {
        const b = this._mountainBox();
        return {x: b.x + b.w * .53, y: b.y - b.h};
    }

    _orbPos(t) {
        const W = this.W, EY = this.EY, R = this.R;
        const start = 7.6, enter = .7, m = this._mountainPeak();
        const a = W * .30, u = (t - start - enter) * 1.05 + Math.PI / 2 * 3;
        const den = 1 + Math.sin(u) ** 2;
        const lx = W / 2 + a * Math.cos(u) / den;
        const ly = EY + R * .1 + a * .62 * Math.sin(u) * Math.cos(u) / den;
        if (t < start + enter) {
            const k = easeInOut(clamp((t - start) / enter));
            return {x: lerp(m.x, lx, k), y: lerp(m.y, ly, k) - Math.sin(k * Math.PI) * this.H * .12};
        }
        if (t > 14.3) {
            const k = easeIn(clamp((t - 14.3) / .55));
            return {x: lerp(lx, W * .92, k), y: lerp(ly, this.streakY, k)};
        }
        return {x: lx, y: ly};
    }

    _headX(t) {
        if (t < .6)
            return -40 + (this.W + 40) * easeOutExpo(t / .6);
        return Math.min(1, t / BREAK) * this.W;
    }

    // ---------- per frame ----------
    _frame() {
        if (!this._root)
            return;
        const nowUs = GLib.get_monotonic_time();
        const dt = Math.min(.05, (nowUs - this._last) / 1e6);
        this._last = nowUs;
        const t = this._now();
        this.t = t;
        this.dt = dt;

        const due = this._cues.filter(c => c.at <= t);
        this._cues = this._cues.filter(c => c.at > t);
        for (const c of due)
            c.fn();
        if (!this._ending)
            this._cueSheet(t);
        this._drive(t, dt);

        // shaking SQUEEZE
        if (this._caption?.shake) {
            for (const wb of this._caption.words) {
                wb.translation_x = (Math.random() - .5) * 4;
                wb.translation_y = (Math.random() - .5) * 2;
                wb.rotation_angle_z = (Math.random() - .5) * 2;
            }
        }

        const left = Math.max(0, Math.ceil(BREAK - t));
        if (left !== this._shown) {
            this._shown = left;
            const c = this._count;
            c.text = `${left}`;
            c.remove_all_transitions();
            c.translation_y = -10;
            c.opacity = 50;
            c.ease({translation_y: 0, duration: 380, mode: AM.EASE_OUT_BACK});
            c.ease({opacity: 255, duration: 300, mode: AM.EASE_OUT_QUAD});
        }

        this._fx.queue_repaint();

        if (t >= BREAK + .45 && !this._ending)
            this.end();
        if (this._ending && t > this._endAt + .5)
            this._finish();
    }

    _drive(t, dt) {
        const S = this.S, W = this.W, H = this.H, EY = this.EY, R = this.R;
        const sc = this._scene(t), ms = t * 1000;
        let tx = 0, ty = 0;
        S.tilt.t = 0; S.pupil.t = 1; S.happy.t = 0; S.squeeze.t = 0; S.brow.t = 0;

        if (sc === 'hello') {
            tx = Math.sin(t * 1.7) * .15;
            ty = .05;
        }
        if (sc === 'far' && !this._ending) {
            const m = this._mountainPeak();
            tx = clamp((m.x - W / 2) / (W * .28), -1, 1);
            ty = clamp((m.y - EY) / (H * .35), -1, 1);
            S.pupil.t = .72;
            S.brow.t = 6;
            const k = clamp((t - 3.6) / 3.0);
            const want = t > 3.8 && t < 7.3 ? 255 : 0;
            if (this._ft.opacity !== want && !this._ft.get_transition('opacity'))
                this._ft.ease({opacity: want, duration: 300, mode: AM.EASE_OUT_QUAD});
            this._ft.text = `${Math.round(easeOut(k) * 20)} FT`;
            const e = {x: W / 2 + this.GAP + R * .6, y: EY};
            const mx = lerp(e.x, m.x, .5), my = lerp(e.y, m.y, .5) - 16;
            this._ft.set_position(Math.round(mx - this._ft.width / 2), Math.round(my - this._ft.height / 2));
        } else if (this._ft.opacity > 0 && !this._ft.get_transition('opacity')) {
            this._ft.ease({opacity: 0, duration: 300, mode: AM.EASE_OUT_QUAD});
        }
        if (sc === 'follow' || (sc === 'squeeze' && t < 14.9)) {
            const o = this._orbPos(t);
            tx = clamp((o.x - W / 2) / (W * .30), -1, 1);
            ty = clamp((o.y - EY) / (H * .30), -1, 1);
            S.pupil.t = 1.05;
        }
        if (sc === 'squeeze' && t >= 14.6) {
            S.squeeze.t = 1;
            S.brow.t = -10;
        }
        if (sc === 'final')
            S.brow.t = 4;

        // the eyes glance at the pointer when it moves (not while following the orb)
        const [px, py] = global.get_pointer();
        const mx = px - this._mon.x, my = py - this._mon.y;
        if (Math.abs(mx - this._mouse.x) + Math.abs(my - this._mouse.y) > 3) {
            if (this._mouse.x >= 0)
                this._mouse.at = ms;
            this._mouse.x = mx;
            this._mouse.y = my;
        }
        if (ms - this._mouse.at < 1400 && sc !== 'follow') {
            tx = clamp((mx - W / 2) / (W * .35), -1, 1);
            ty = clamp((my - EY) / (H * .35), -1, 1);
        }
        if (this._hoverSkip) {       // puppy eyes at the skip button
            tx = clamp((this._skip.x - W / 2) / (W * .35), -1, 1);
            ty = clamp((this._skip.y - EY) / (H * .35), -1, 1);
            S.pupil.t = 1.35;
            S.tilt.t = 1;
            S.brow.t = 8;
        }
        const w = this._winkState(t);
        S.lean.t = w ? w.lean : 0;
        if (w) {
            tx = 0;
            ty = .05;
            S.pupil.t = 1.15;
        }
        S.gx.t = tx;
        S.gy.t = ty;
        for (let n = 0; n < 3; n++) {
            for (const s of this._springs)
                s.step(dt / 3);
        }
    }

    // ---------- drawing ----------
    _paint(area) {
        const cr = area.get_context();
        if (this.S && this.t !== undefined) {
            const t = this.t;
            this._drawGlow(cr, t);
            this._drawMountain(cr, t);
            this._drawStreak(cr, t);
            this._drawOrb(cr, t, this.dt);
            this._drawEyes(cr, t);
        }
        cr.$dispose();
    }

    _drawGlow(cr, t) {
        const W = this.W, sy = this.streakY;
        // red light pooling on the ground, as on the wallpaper
        const hx = this._ending ? this.W : this._headX(t);
        cr.save();
        cr.translate(0, sy);
        cr.scale(1, .22);
        cr.translate(0, -sy);
        const rg = new Cairo.RadialGradient(hx, sy, 0, hx, sy, W * .28);
        rg.addColorStopRGBA(0, 220 / 255, 20 / 255, 60 / 255, .20);
        rg.addColorStopRGBA(1, 220 / 255, 20 / 255, 60 / 255, 0);
        cr.setSource(rg);
        cr.rectangle(0, sy - W * .3, W, W * .6);
        cr.fill();
        cr.restore();
        // dust drifting in the light
        for (const m of this.S.motes) {
            const y = ((m.y - t * .012 * m.z) % 1 + 1) % 1;
            const x = m.x + Math.sin(t * .4 + m.p) * .006 - this.S.gx.x * .004 * m.z;
            rgba(cr, 245, 225, 215, .07 + .18 * m.z * (.5 + .5 * Math.sin(t * 1.3 + m.p)));
            circle(cr, x * W, y * sy, .6 + m.z * 1.1);
            cr.fill();
        }
    }

    _drawStreak(cr, t) {
        const W = this.W, y = this.streakY;
        rgba(cr, 220, 20, 60, .22);
        cr.rectangle(0, y - .5, W, 1);
        cr.fill();
        let hx = this._headX(t), from = 0;
        if (t < .6)
            from = Math.max(0, hx - W * .45);
        if (this._ending) {
            from = easeIn(clamp((t - this._endAt) / .45)) * W;
            hx = W;
        }
        if (hx <= from + 1)
            return;
        const g = new Cairo.LinearGradient(from, 0, hx, 0);
        g.addColorStopRGBA(0, 220 / 255, 20 / 255, 60 / 255, 0);
        g.addColorStopRGBA(.75, 220 / 255, 20 / 255, 60 / 255, .6);
        g.addColorStopRGBA(1, 1, 45 / 255, 85 / 255, 1);
        cr.setSource(g);
        cr.rectangle(from, y - 1, hx - from, 2);
        cr.fill();
        cr.save();
        cr.setOperator(Cairo.Operator.ADD);
        rgba(cr, 255, 45, 85, .12);
        circle(cr, hx, y, 9);
        cr.fill();
        rgba(cr, 255, 240, 240, 1);
        circle(cr, hx, y, 1.8);
        cr.fill();
        cr.restore();
    }

    _drawMountain(cr, t) {
        const k = clamp((t - 3.4) / 1.6), fade = (1 - clamp((t - 7.4) / .6)) * (this._ending ? 0 : 1);
        if (k <= 0 || fade <= 0)
            return;
        const b = this._mountainBox();
        const pts = MOUNT.map(([u, v]) => [b.x + u * b.w, b.y + v * b.h]);
        const seg = [];
        let len = 0;
        for (let i = 1; i < pts.length; i++) {
            const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
            seg.push(d);
            len += d;
        }
        const want = easeInOut(k) * len;
        cr.save();
        cr.setOperator(Cairo.Operator.ADD);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.setLineCap(Cairo.LineCap.ROUND);
        for (const [lw, a] of [[6, .10], [2, .9]]) {
            cr.newPath();
            cr.moveTo(...pts[0]);
            let acc = 0, tip = pts[0];
            for (let i = 1; i < pts.length; i++) {
                if (acc + seg[i - 1] <= want) {
                    cr.lineTo(...pts[i]);
                    acc += seg[i - 1];
                    tip = pts[i];
                } else {
                    const f = (want - acc) / seg[i - 1];
                    tip = [lerp(pts[i - 1][0], pts[i][0], f), lerp(pts[i - 1][1], pts[i][1], f)];
                    cr.lineTo(...tip);
                    break;
                }
            }
            rgba(cr, 255, 45, 85, a * fade);
            cr.setLineWidth(lw);
            cr.stroke();
            if (lw === 2 && k < 1) {
                rgba(cr, 255, 255, 255, fade);
                circle(cr, tip[0], tip[1], 2.2);
                cr.fill();
            }
        }
        cr.restore();
        // dotted measuring line from the eyes to the peak, marching
        const p = this._mountainPeak(), e = {x: this.W / 2 + this.GAP + this.R * .6, y: this.EY};
        const mk = clamp((t - 3.8) / .8) * fade;
        if (mk > 0) {
            cr.save();
            cr.setDash([2, 7], -t * 30);
            rgba(cr, 245, 238, 230, .45 * mk);
            cr.setLineWidth(1.2);
            cr.newPath();
            cr.moveTo(e.x, e.y);
            cr.lineTo(lerp(e.x, p.x, mk), lerp(e.y, p.y, mk));
            cr.stroke();
            cr.restore();
        }
    }

    _drawOrb(cr, t, dt) {
        const S = this.S;
        const live = t > 7.6 && t < 14.9 && !this._ending;
        if (live) {
            const o = this._orbPos(t);
            S.trail.push({x: o.x, y: o.y});
            if (Math.random() < .55) {
                S.sparks.push({x: o.x, y: o.y, vx: (Math.random() - .5) * 90,
                    vy: (Math.random() - .5) * 90 - 20, life: 1});
            }
        }
        if (!live || S.trail.length > 46)
            S.trail.splice(0, live ? S.trail.length - 46 : 3);
        cr.save();
        cr.setOperator(Cairo.Operator.ADD);
        cr.setLineCap(Cairo.LineCap.ROUND);
        const n = S.trail.length;
        for (let i = 1; i < n; i++) {
            const k = i / n;
            rgba(cr, 255, 30 + 60 * k, 70 + 40 * k, .75 * k * k);
            cr.setLineWidth(1 + 7 * k * k);
            cr.newPath();
            cr.moveTo(S.trail[i - 1].x, S.trail[i - 1].y);
            cr.lineTo(S.trail[i].x, S.trail[i].y);
            cr.stroke();
        }
        for (const s of S.sparks) {
            s.x += s.vx * dt;
            s.y += s.vy * dt;
            s.vy += 60 * dt;
            s.life -= dt * 1.6;
            if (s.life > 0) {
                rgba(cr, 255, 120, 140, s.life * .8);
                cr.rectangle(s.x, s.y, 1.6, 1.6);
                cr.fill();
            }
        }
        S.sparks = S.sparks.filter(s => s.life > 0);
        if (live && n) {
            const o = S.trail[n - 1], r = 26 * (1 + .15 * Math.sin(t * 14));
            const g = new Cairo.RadialGradient(o.x, o.y, 0, o.x, o.y, r);
            g.addColorStopRGBA(0, 1, 240 / 255, 240 / 255, 1);
            g.addColorStopRGBA(.18, 1, 45 / 255, 85 / 255, .9);
            g.addColorStopRGBA(1, 1, 45 / 255, 85 / 255, 0);
            cr.setSource(g);
            circle(cr, o.x, o.y, r);
            cr.fill();
        }
        cr.restore();
    }

    _drawSparkle(cr, x, y, size, rot, alpha) {
        if (size <= .5 || alpha <= 0)
            return;
        cr.save();
        cr.translate(x, y);
        cr.rotate(rot);
        cr.setOperator(Cairo.Operator.ADD);
        const g = new Cairo.RadialGradient(0, 0, 0, 0, 0, size * 1.6);
        g.addColorStopRGBA(0, 1, 45 / 255, 85 / 255, .35 * alpha);
        g.addColorStopRGBA(1, 1, 45 / 255, 85 / 255, 0);
        cr.setSource(g);
        circle(cr, 0, 0, size * 1.6);
        cr.fill();
        rgba(cr, 255, 248, 244, alpha);
        cr.newPath();
        for (let i = 0; i < 8; i++) {
            const a = i * Math.PI / 4, r = i % 2 ? size * .16 : size;
            cr.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        }
        cr.closePath();
        cr.fill();
        cr.restore();
    }

    // One cartoon eye. side = -1 left, +1 right.
    _drawEye(cr, cx, cy, side, open, p = {}) {
        const S = this.S, R = this.R;
        const wk = p.wink || 0, esc = p.scale || 1;
        cy -= R * .06 * wk * (1 - open);                       // cheek pushes the eye up
        const pop = Math.max(0, S.pop.x) * esc;
        if (pop < .02)
            return;
        const blinkSq = 1 - open;                              // squash while blinking
        const sy = pop * S.sq.x * (1 - (.10 + .12 * wk) * blinkSq);
        const sx = pop * (1 + .07 * blinkSq) / Math.max(.6, Math.sqrt(Math.max(S.sq.x, .01)));
        const rx = R * .80 * sx, ry = R * Math.max(sy, .01);
        const happy = clamp(S.happy.x), squeeze = clamp(S.squeeze.x);
        const winkShut = wk * (1 - open);
        const shut = Math.max(happy, squeeze, winkShut);
        const ery = ry * (1 - shut * .9);

        if (shut < .98) {
            cr.pushGroup();
            ellipse(cr, cx, cy, rx, ery);
            const g = new Cairo.RadialGradient(cx - rx * .3, cy - ry * .35, R * .1, cx, cy, R * 1.05);
            g.addColorStopRGBA(0, 1, 250 / 255, 244 / 255, 1);
            g.addColorStopRGBA(.75, 236 / 255, 226 / 255, 216 / 255, 1);
            g.addColorStopRGBA(1, 191 / 255, 177 / 255, 165 / 255, 1);
            cr.setSource(g);
            cr.fillPreserve();
            cr.save();
            cr.clip();
            // pupil: big, dark, crimson rim, a shine dot that stays put
            const px = cx + S.gx.x * rx * .42, py = cy + S.gy.x * ry * .40;
            const pr = R * .36 * clamp(S.pupil.x, .5, 1.5), pk = sy / Math.max(pop, .01);
            rgba(cr, 155, 15, 46, 1);
            ellipse(cr, px, py, pr * 1.08, pr * 1.08 * pk);
            cr.fill();
            rgba(cr, 16, 11, 10, 1);
            ellipse(cr, px, py, pr, pr * pk);
            cr.fill();
            rgba(cr, 255, 255, 255, 1);
            circle(cr, px - pr * .38, py - pr * .42, pr * .28);
            cr.fill();
            rgba(cr, 255, 255, 255, .75);
            circle(cr, px + pr * .35, py + pr * .3, pr * .11);
            cr.fill();
            // upper lid slides down, lower lid lifts a little
            if (open < 1 && !wk) {
                const top = cy - ry - 2, edge = lerp(cy - ry - 2, cy + ry * .25, 1 - open);
                rgba(cr, 42, 32, 28, 1);
                cr.newPath();
                cr.moveTo(cx - rx - 2, top);
                cr.lineTo(cx + rx + 2, top);
                cr.lineTo(cx + rx + 2, edge - ry * .15);
                quad(cr, cx + rx + 2, edge - ry * .15, cx, edge + ry * .35, cx - rx - 2, edge - ry * .15);
                cr.closePath();
                cr.fill();
                const low = lerp(cy + ry + 2, cy + ry * .25, 1 - open);
                cr.moveTo(cx - rx - 2, cy + ry + 2);
                cr.lineTo(cx + rx + 2, cy + ry + 2);
                cr.lineTo(cx + rx + 2, low + ry * .1);
                quad(cr, cx + rx + 2, low + ry * .1, cx, low - ry * .12, cx - rx - 2, low + ry * .1);
                cr.closePath();
                cr.fill();
                // lash line on the closing lid
                rgba(cr, 245, 238, 230, clamp((1 - open) * 1.6));
                cr.setLineWidth(R * .055);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.moveTo(cx - rx * .92, edge - ry * .12);
                quad(cr, cx - rx * .92, edge - ry * .12, cx, edge + ry * .32, cx + rx * .92, edge - ry * .12);
                cr.stroke();
            }
            cr.restore();
            // rim light on the outer side, like red light painting hitting it
            cr.newPath();
            rgba(cr, 255, 45, 85, .55);
            cr.setLineWidth(2.5);
            if (side > 0)
                ellipse(cr, cx, cy, rx, ery, -1.1, .5);
            else
                ellipse(cr, cx, cy, rx, ery, Math.PI - .5, Math.PI + 1.1);
            cr.stroke();
            cr.popGroupToSource();
            cr.paintWithAlpha(1 - clamp(shut * 1.7));
        }

        // glyphs: wink arch, > < for squeeze, ^ for happy
        if (shut > .02) {
            cr.save();
            rgba(cr, 245, 238, 230, shut);
            cr.setLineWidth(R * .13);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            const jx = squeeze > .5 ? (Math.random() - .5) * 3 : 0, jy = squeeze > .5 ? (Math.random() - .5) * 3 : 0;
            cr.newPath();
            if (winkShut >= Math.max(squeeze, happy)) {
                const ay = cy + R * .10, sp = R * .58;
                cr.setLineWidth(R * .15);
                cr.moveTo(cx - sp, ay + R * .10);
                quad(cr, cx - sp, ay + R * .10, cx, ay - R * .62, cx + sp, ay + R * .10);
                cr.stroke();
                cr.setLineWidth(R * .075);
                const ox = cx + side * sp * .98, oy = ay + R * .06;
                for (const [a, l] of [[-.75, .30], [-.25, .34], [.2, .26]]) {
                    cr.moveTo(ox, oy);
                    cr.lineTo(ox + side * Math.cos(a) * R * l, oy + Math.sin(a) * R * l);
                }
            } else if (squeeze > happy) {
                const d = -side;   // left eye ">", right eye "<"
                cr.moveTo(cx - d * R * .45 + jx, cy - R * .38 + jy);
                cr.lineTo(cx + d * R * .35 + jx, cy + jy);
                cr.lineTo(cx - d * R * .45 + jx, cy + R * .38 + jy);
            } else {
                cr.moveTo(cx - R * .55, cy + R * .18);
                quad(cr, cx - R * .55, cy + R * .18, cx, cy - R * .7, cx + R * .55, cy + R * .18);
            }
            cr.stroke();
            cr.restore();
        }

        // brow
        const lift = S.brow.x + (1 - open) * -4 + (p.brow || 0), tilt = S.tilt.x + (p.browTilt || 0);
        const by = cy - ry - R * .32 - lift;
        cr.save();
        cr.translate(cx, by);
        cr.rotate(side * (-.10 - tilt * .38) + side * squeeze * .3);
        rgba(cr, 245, 238, 230, 1);
        cr.setLineWidth(R * .12);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.newPath();
        cr.moveTo(-R * .42, R * .04);
        quad(cr, -R * .42, R * .04, 0, -R * .12, R * .42, R * .04);
        cr.stroke();
        cr.restore();
    }

    _drawEyes(cr, t) {
        const S = this.S, R = this.R, GAP = this.GAP;
        let open = this._openness(t * 1000);
        if (S.pop.x < .9 && t < 1)
            open = Math.min(open, clamp(S.pop.x));
        // the face bobs gently and leans toward where it looks
        const fx = this.W / 2 + S.gx.x * R * .25;
        let fy = this.EY + Math.sin(t * 2.1) * 3 + S.gy.x * R * .12;
        if (this._ending) {              // dive into the streak
            const k = easeIn(clamp((t - this._endAt) / .35));
            fy = lerp(fy, this.streakY, k);
            S.sq.x = lerp(S.sq.x, .05, k);
        }
        const w = this._winkState(t);
        cr.save();
        cr.translate(fx, fy);
        cr.rotate(S.lean.x);
        cr.translate(-fx, -fy);
        if (w) {
            this._drawEye(cr, fx - GAP, fy, -1, w.open,
                {wink: 1, brow: -10 * w.hold, browTilt: -.55 * w.hold});
            this._drawEye(cr, fx + GAP, fy, 1, 1, {scale: 1 + .09 * w.hold, brow: 14 * w.hold});
            // sparkle off the open eye: pops, spins, fades
            const k = (w.d - .24) / .55;
            if (k > 0 && k < 1) {
                const sz = R * .34 * (k < .2 ? easeOut(k / .2) * 1.25 : lerp(1.25, 0, easeIn((k - .2) / .8)));
                this._drawSparkle(cr, fx + GAP + R * .78, fy - R * .92, sz, k * 1.6, 1);
                const k2 = k - .18;
                if (k2 > 0) {
                    this._drawSparkle(cr, fx + GAP + R * 1.12, fy - R * .5,
                        R * .16 * Math.sin(Math.min(1, k2 / .6) * Math.PI), -k2 * 2, .9);
                }
            }
        } else {
            this._drawEye(cr, fx - GAP, fy, -1, open);
            this._drawEye(cr, fx + GAP, fy, 1, open);
        }
        cr.restore();
    }
}
