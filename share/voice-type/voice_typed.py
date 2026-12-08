"""voice-typed: local speech-to-text daemon for voice typing.

Listens on $XDG_RUNTIME_DIR/voice-type.sock. One command per connection:
  start   begin recording from the default mic (model loads meanwhile)
  stop    stop recording, transcribe, reply with the text
  cancel  stop recording and throw it away
  ping    reply "ok"
The GNOME extension voice-type@arco sends these while you hold Super+Alt+V.

Config (optional) ~/.config/voice-type.conf, key = value lines:
  model = auto         auto (small on charger, base on battery) | tiny | base | small | medium
  language = hinglish  hinglish (English + Romanized Hindi) | en | hi | auto
"""
import json
import os
import re
import signal
import socket
import subprocess
import wave
import threading
import time

RUN = os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
SOCK = os.path.join(RUN, "voice-type.sock")
WAV = os.path.join(RUN, "voice-type.wav")
MODELS = os.path.expanduser("~/.local/share/voice-type/models")
UNLOAD_AFTER = 15 * 60  # free RAM when unused this long
# Whisper copies the style of this prompt, so Hindi comes out in Roman letters.
HINGLISH_PROMPT = ("Haan bhai, main kal college aaunga. Okay, let's meet at 5 pm. "
                   "Kya scene hai? Theek hai, I'll send the file.")


def _norm(t):
    return re.sub(r"[^a-z0-9 ]", "", t.lower()).strip()


_PROMPT = _norm(HINGLISH_PROMPT)


def clean(segs):
    """Drop what Whisper invents instead of hearing it, then join the rest.
    Greedy decoding without temperature fallback also loses Whisper's own repeat
    check, so a quiet clip can come back as one sentence looped 30 times."""
    keep = []
    for s in segs:
        text = s.text.strip()
        if not text:
            continue
        if s.no_speech_prob > 0.5 and s.avg_logprob < -0.7:
            continue  # background noise heard as "You", "Yes."
        if s.compression_ratio > 2.4:
            continue  # a loop: the same words over and over
        n = _norm(text)
        if s.no_speech_prob > 0.3 and len(n) >= 8 and n in _PROMPT:
            continue  # the Hinglish prompt echoed back on near-silence
        keep.append(text)
    # a loop split across segments, or inside one: say each sentence once in a row
    out = []
    for sent in re.split(r"(?<=[.?!])\s+", " ".join(keep)):
        if sent and (not out or _norm(sent) != _norm(out[-1])):
            out.append(sent)
    return " ".join(out).strip()


def on_battery():
    for b in os.listdir("/sys/class/power_supply"):
        if b.startswith("BAT"):
            try:
                with open(f"/sys/class/power_supply/{b}/status") as f:
                    return f.read().strip() == "Discharging"
            except OSError:
                pass
    return False


def config():
    c = {"model": "auto", "language": "hinglish"}
    try:
        with open(os.path.expanduser("~/.config/voice-type.conf")) as f:
            for line in f:
                if "=" in line and not line.lstrip().startswith("#"):
                    k, v = line.split("=", 1)
                    c[k.strip()] = v.strip()
    except OSError:
        pass
    return c


class Engine:
    def __init__(self):
        self.model = None
        self.name = None
        self.lock = threading.Lock()
        self.last_used = time.time()

    @staticmethod
    def pick():
        """Configured model if downloaded, else the best one that is."""
        want = config()["model"]
        if want == "auto":  # power-saver on battery makes "small" ~3x slower
            want = "base" if on_battery() else "small"
        order = [want] + [m for m in ("small", "base", "tiny", "medium") if m != want]
        for m in order:
            d = os.path.join(MODELS, m)
            if os.path.exists(os.path.join(d, ".complete")):
                return m, d
        raise RuntimeError("no speech model downloaded yet")

    def load(self):
        want, path = self.pick()
        with self.lock:
            if self.model is None or self.name != want:
                from faster_whisper import WhisperModel
                self.model = WhisperModel(path, device="cpu", compute_type="int8",
                                          cpu_threads=max(2, (os.cpu_count() or 4) - 2))
                self.name = want
            self.last_used = time.time()

    def unload_if_idle(self):
        with self.lock:
            if self.model and time.time() - self.last_used > UNLOAD_AFTER:
                self.model = None

    def transcribe(self, path):
        self.load()
        lang = config()["language"]
        # Greedy, no temperature fallback: fallback re-decodes noisy audio
        # up to 6 times (one 3 s clip took 27 s).
        kw = {"beam_size": 1, "temperature": 0.0, "condition_on_previous_text": False,
              "vad_filter": True, "vad_parameters": {"min_silence_duration_ms": 500}}
        if lang == "hinglish":
            kw.update(language="en", initial_prompt=HINGLISH_PROMPT)
        elif lang in ("en", "hi"):
            kw["language"] = lang
        import numpy as np
        with wave.open(path, "rb") as w:  # 16 kHz mono s16 from pw-record
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
        audio = pcm.astype(np.float32) / 32768.0
        t = time.time()
        with self.lock:
            segs, _ = self.model.transcribe(audio, **kw)
            segs = list(segs)
            text = clean(segs)
            self.last_used = time.time()
        # one line per dictation in the journal, never the words themselves
        rms = float(np.sqrt((audio ** 2).mean())) if len(audio) else 0.0
        scores = " ".join(f"[nsp={s.no_speech_prob:.2f} lp={s.avg_logprob:.2f} cr={s.compression_ratio:.1f}]"
                          for s in segs)
        print(f"{self.name}: {len(audio) / 16000:.1f}s audio, level {rms:.4f}, {len(segs)} segments "
              f"{scores} -> {len(text)} chars in {time.time() - t:.1f}s", flush=True)
        return text


def mics():
    """Microphones to record from: the default one, plus the laptop's built-in
    ones (ALSA). A dongle or earphones without a mic record pure silence, so
    recording several and keeping the loudest still hears you. Other Bluetooth
    mics are left alone: opening one drops headphones into low-quality call mode."""
    try:
        default = subprocess.run(["pactl", "get-default-source"], capture_output=True,
                                 text=True, timeout=3).stdout.strip()
        dump = json.loads(subprocess.run(["pw-dump"], capture_output=True, text=True,
                                         timeout=5).stdout or "[]")
    except (OSError, subprocess.SubprocessError, ValueError):
        return [None]
    names = []
    for o in dump:
        props = (o.get("info") or {}).get("props") or {}
        if props.get("media.class") != "Audio/Source":
            continue
        name = props.get("node.name")
        if name == default or props.get("device.api") == "alsa":
            names.append(name)
    return names or [None]


def level(path):
    """Loudness (RMS of 16-bit samples) of a WAV, 0 if unreadable."""
    import numpy as np
    try:
        with wave.open(path, "rb") as w:
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    except (OSError, EOFError, wave.Error):
        return 0.0
    return float(np.sqrt((pcm.astype(np.float32) ** 2).mean())) if len(pcm) else 0.0


class Recorder:
    def __init__(self):
        self.procs = []

    def start(self):
        self.stop()
        try:
            os.unlink(WAV)
        except OSError:
            pass
        self.procs = []
        for i, mic in enumerate(mics()):
            path = f"{WAV}.{i}"
            cmd = ["pw-record", "--rate", "16000", "--channels", "1", "--format", "s16",
                   "--media-role", "Communication"]
            if mic:
                cmd += ["--target", mic]
            self.procs.append((path, mic, subprocess.Popen(
                cmd + [path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)))

    def stop(self):
        """Stop recording; keep the loudest mic's take as WAV. True if it is long enough."""
        if not self.procs:
            return False
        for _, _, p in self.procs:
            if p.poll() is None:
                p.send_signal(signal.SIGINT)  # lets pw-record finish the WAV
        for _, _, p in self.procs:
            try:
                p.wait(3)
            except subprocess.TimeoutExpired:
                p.kill()
        takes = [(level(path), path, mic) for path, mic, _ in self.procs
                 if os.path.exists(path) and os.path.getsize(path) > 16000]  # > ~0.5 s
        self.procs = []
        if takes:
            best = max(takes)
            os.replace(best[1], WAV)
            print(f"mic: {best[2] or 'default'} (level {best[0]:.0f}; "
                  + ", ".join(f"{(m or 'default').split('.')[-1]}={l:.0f}" for l, _, m in takes) + ")",
                  flush=True)
        for _, path, _ in takes:
            try:
                os.unlink(path)  # never keep recordings
            except OSError:
                pass
        return bool(takes)


def handle(conn, engine, rec):
    cmd = conn.recv(64).decode().strip()
    reply = ""
    try:
        if cmd == "ping":
            reply = "ok"
        elif cmd == "start":
            rec.start()
            threading.Thread(target=engine.load, daemon=True).start()
            reply = "ok"
        elif cmd == "cancel":
            rec.stop()
            reply = "ok"
        elif cmd == "stop":
            try:
                if rec.stop():
                    reply = engine.transcribe(WAV)
                else:
                    print("stop: recording missing or under 0.5 s", flush=True)
            finally:
                try:
                    os.unlink(WAV)  # never keep recordings
                except OSError:
                    pass
        else:
            reply = "ERR unknown command"
    except Exception as e:  # report instead of dying
        reply = f"ERR {e}"
    conn.sendall(reply.encode())


def main():
    engine, rec = Engine(), Recorder()
    try:
        os.unlink(SOCK)
    except OSError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    os.chmod(SOCK, 0o600)
    srv.listen(4)
    srv.settimeout(60)

    def stop_all(*_):
        rec.stop()
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop_all)

    while True:
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            engine.unload_if_idle()
            continue
        with conn:
            handle(conn, engine, rec)


if __name__ == "__main__":
    main()
