/**
 * Firzan — Interactive SVG Chess Board & Web Audio Sound Synthesizer
 *
 * Features:
 * - HiDPI cburnett SVG pieces served offline from python-chess
 * - Smooth CSS transform piece-slide animations
 * - Drag-and-drop + click-to-move with legal destination dots/rings
 * - Inline promotion chooser right on the target file
 * - Lichess-style right-click calculation circles & arrows (Shift=red, Alt=blue, Ctrl=amber)
 * - Hint pulse halo, check radial glow, last-move tint, solution/wrong arrows
 */

const FILES = "abcdefgh";
const PROMO_ORDER = ["q", "r", "b", "n"];

// Exact En Croissant move-quality colors (the owner prefers them to softer ones that match the
// theme) & SCID 5.2 custom 100x100 SVG glyph outlines (from C:\Program Files\SCID 5.2\bin\tcl\board.tcl)
const NAG_MOVE_QUALITY = {
  3: { sym: "!!", cls: "nag-brilliant", color: "#0c8599" },
  1: { sym: "!",  cls: "nag-good",      color: "#099268" },
  5: { sym: "!?", cls: "nag-interesting", color: "#66a80f" },
  6: { sym: "?!", cls: "nag-dubious",   color: "#f08c00" },
  2: { sym: "?",  cls: "nag-mistake",   color: "#e8590c" },
  4: { sym: "??", cls: "nag-blunder",   color: "#e03131" },
};

const NAG_EVAL_MAP = {
  10: "=",
  13: "~",
  14: "+=",
  15: "=+",
  16: "+/-",
  17: "-/+",
  18: "+-",
  19: "-+",
  20: "+--",
  21: "--+",
  146: "N",
};

const NAG_EVAL_COLOR = "#343a40";

const NAG_GLYPH_PATHS = {
  "!!": "M71.967 62.349h-9.75l-2.049-39.083h13.847zM60.004 76.032q0-3.77 2.049-5.244 2.048-1.557 4.998-1.557 2.867 0 4.916 1.557 2.048 1.475 2.048 5.244 0 3.605-2.048 5.244-2.049 1.556-4.916 1.556-2.95 0-4.998-1.556-2.049-1.64-2.049-5.244zM37.967 62.349h-9.75l-2.049-39.083h13.847zM26.004 76.032q0-3.77 2.049-5.244 2.048-1.557 4.998-1.557 2.867 0 4.916 1.557 2.048 1.475 2.048 5.244 0 3.605-2.048 5.244-2.049 1.556-4.916 1.556-2.95 0-4.998-1.556-2.049-1.64-2.049-5.244z",
  "!":  "M54.967 62.349h-9.75l-2.049-39.083h13.847zM43.004 76.032q0-3.77 2.049-5.244 2.048-1.557 4.998-1.557 2.867 0 4.916 1.557 2.048 1.475 2.048 5.244 0 3.605-2.048 5.244-2.049 1.556-4.916 1.556-2.95 0-4.998-1.556-2.049-1.64-2.049-5.244z",
  "!?": "M60.823 58.9q0-4.098 1.72-6.883 1.721-2.786 5.9-5.818 3.687-2.622 5.243-4.506 1.64-1.966 1.64-4.588t-1.967-3.933q-1.885-1.393-5.326-1.393t-6.8 1.065q-3.36 1.065-6.883 2.868l-4.343-8.767q4.015-2.212 8.685-3.605 4.67-1.393 10.242-1.393 8.521 0 13.192 4.097 4.752 4.096 4.752 10.405 0 3.36-1.065 5.818-1.066 2.458-3.196 4.588-2.13 2.048-5.326 4.424-2.376 1.72-3.687 2.95-1.31 1.229-1.802 2.376-.41 1.147-.41 2.868v2.376h-10.57zm-1.311 16.632q0-3.77 2.048-5.244 2.049-1.557 4.998-1.557 2.868 0 4.916 1.557 2.049 1.475 2.049 5.244 0 3.605-2.049 5.244-2.048 1.556-4.916 1.556-2.95 0-4.998-1.556-2.048-1.64-2.048-5.244zM36.967 61.849h-9.75l-2.049-39.083h13.847zM25.004 75.532q0-3.77 2.049-5.244 2.048-1.557 4.998-1.557 2.867 0 4.916 1.557 2.048 1.475 2.048 5.244 0 3.605-2.048 5.244-2.049 1.556-4.916 1.556-2.95 0-4.998-1.556-2.049-1.64-2.049-5.244z",
  "?!": "M37.734 21.947c-3.714 0-7.128.464-10.242 1.393-3.113.928-6.009 2.13-8.685 3.605l4.343 8.766c2.35-1.202 4.644-2.157 6.883-2.867a22.366 22.366 0 0 1 6.799-1.065c2.294 0 4.07.464 5.326 1.393 1.311.874 1.967 2.186 1.967 3.933 0 1.748-.546 3.277-1.639 4.588-1.038 1.257-2.786 2.758-5.244 4.506-2.786 2.021-4.751 3.961-5.898 5.819-1.147 1.857-1.721 4.15-1.721 6.88v2.952h10.568v-2.377c0-1.147.137-2.103.41-2.868.328-.764.93-1.557 1.803-2.376.874-.82 2.104-1.803 3.688-2.95 2.13-1.584 3.906-3.058 5.326-4.424 1.42-1.42 2.485-2.95 3.195-4.59.71-1.638 1.065-3.576 1.065-5.816 0-4.206-1.584-7.675-4.752-10.406-3.114-2.731-7.51-4.096-13.192-4.096zm24.745.819l2.048 39.084h9.75l2.047-39.084zM35.357 68.73c-1.966 0-3.632.52-4.998 1.557-1.365.983-2.047 2.732-2.047 5.244 0 2.404.682 4.152 2.047 5.244 1.366 1.038 3.032 1.557 4.998 1.557 1.912 0 3.55-.519 4.916-1.557 1.366-1.092 2.05-2.84 2.05-5.244 0-2.512-.684-4.26-2.05-5.244-1.365-1.038-3.004-1.557-4.916-1.557zm34.004 0c-1.966 0-3.632.52-4.998 1.557-1.365.983-2.049 2.732-2.049 5.244 0 2.404.684 4.152 2.05 5.244 1.365 1.038 3.03 1.557 4.997 1.557 1.912 0 3.55-.519 4.916-1.557 1.366-1.092 2.047-2.84 2.047-5.244 0-2.512-.681-4.26-2.047-5.244-1.365-1.038-3.004-1.557-4.916-1.557z",
  "?":  "M40.436 60.851q0-4.66 1.957-7.83 1.958-3.17 6.712-6.619 4.195-2.983 5.967-5.127 1.864-2.237 1.864-5.22 0-2.983-2.237-4.475-2.144-1.585-6.06-1.585-3.915 0-7.737 1.212t-7.83 3.263l-4.941-9.975q4.568-2.517 9.881-4.101 5.314-1.585 11.653-1.585 9.695 0 15.008 4.661 5.407 4.661 5.407 11.839 0 3.822-1.212 6.619-1.212 2.796-3.635 5.22-2.424 2.33-6.06 5.034-2.703 1.958-4.195 3.356-1.491 1.398-2.05 2.703-.467 1.305-.467 3.263v2.703H40.436zm-1.492 18.924q0-4.288 2.33-5.966 2.331-1.771 5.687-1.771 3.263 0 5.594 1.771 2.33 1.678 2.33 5.966 0 4.102-2.33 5.966-2.331 1.772-5.594 1.772-3.356 0-5.686-1.772-2.33-1.864-2.33-5.966z",
  "??": "M31.8 22.22c-3.675 0-7.052.46-10.132 1.38-3.08.918-5.945 2.106-8.593 3.565l4.298 8.674c2.323-1.189 4.592-2.136 6.808-2.838a22.138 22.138 0 0 1 6.728-1.053c2.27 0 4.025.46 5.268 1.378 1.297.865 1.946 2.16 1.946 3.89s-.541 3.242-1.622 4.539c-1.027 1.243-2.756 2.73-5.188 4.458-2.756 2-4.7 3.918-5.836 5.755-1.134 1.837-1.702 4.107-1.702 6.808v2.92h10.457v-2.35c0-1.135.135-2.082.406-2.839.324-.756.918-1.54 1.783-2.35.864-.81 2.079-1.784 3.646-2.918 2.107-1.568 3.863-3.026 5.268-4.376 1.405-1.405 2.46-2.92 3.162-4.541.703-1.621 1.054-3.54 1.054-5.755 0-4.161-1.568-7.592-4.702-10.294-3.08-2.702-7.43-4.052-13.05-4.052zm38.664 0c-3.675 0-7.053.46-10.133 1.38-3.08.918-5.944 2.106-8.591 3.565l4.295 8.674c2.324-1.189 4.593-2.136 6.808-2.838a22.138 22.138 0 0 1 6.728-1.053c2.27 0 4.026.46 5.269 1.378 1.297.865 1.946 2.16 1.946 3.89s-.54 3.242-1.62 4.539c-1.027 1.243-2.757 2.73-5.189 4.458-2.756 2-4.7 3.918-5.835 5.755-1.135 1.837-1.703 4.107-1.703 6.808v2.92h10.457v-2.35c0-1.135.134-2.082.404-2.839.324-.756.918-1.54 1.783-2.35.865-.81 2.081-1.784 3.648-2.918 2.108-1.568 3.864-3.026 5.269-4.376 1.405-1.405 2.46-2.92 3.162-4.541.702-1.621 1.053-3.54 1.053-5.755 0-4.161-1.567-7.592-4.702-10.294-3.08-2.702-7.43-4.052-13.05-4.052zM29.449 68.504c-1.945 0-3.593.513-4.944 1.54-1.351.973-2.027 2.703-2.027 5.188 0 2.378.676 4.108 2.027 5.188 1.35 1.027 3 1.54 4.944 1.54 1.892 0 3.512-.513 4.863-1.54 1.35-1.08 2.026-2.81 2.026-5.188 0-2.485-.675-4.215-2.026-5.188-1.351-1.027-2.971-1.54-4.863-1.54zm38.663 0c-1.945 0-3.592.513-4.943 1.54-1.35.973-2.026 2.703-2.026 5.188 0 2.378.675 4.108 2.026 5.188 1.351 1.027 2.998 1.54 4.943 1.54 1.891 0 3.513-.513 4.864-1.54 1.351-1.08 2.027-2.81 2.027-5.188 0-2.485-.676-4.215-2.027-5.188-1.35-1.027-2.973-1.54-4.864-1.54z",
  "+--": "M22.5 38H29.5V46.5H38V53.5H29.5V62H22.5V53.5H14V46.5H22.5ZM46 46.5H63V53.5H46ZM69 46.5H86V53.5H69Z",
  "+-":  "M28.5 37H35.5V46.5H45V53.5H35.5V63H28.5V53.5H19V46.5H28.5ZM55 46.5H81V53.5H55Z",
  "+/-": "M46.5 27H53.5V39.5H66V46.5H53.5V59H46.5V46.5H34V39.5H46.5ZM34 66H66V73H34Z",
  "+=":  "M46.5 20H53.5V32.5H66V39.5H53.5V52H46.5V39.5H34V32.5H46.5ZM34 59H66V66H34ZM34 73H66V80H34Z",
  "=":   "M30 38H70V45H30ZM30 55H70V62H30Z",
  "=+":  "M34 20H66V27H34ZM34 34H66V41H34ZM46.5 48H53.5V60.5H66V67.5H53.5V80H46.5V67.5H34V60.5H46.5Z",
  "-/+": "M34 27H66V34H34ZM46.5 41H53.5V53.5H66V60.5H53.5V73H46.5V60.5H34V53.5H46.5Z",
  "-+":  "M19 46.5H45V53.5H19ZM64.5 37H71.5V46.5H81V53.5H71.5V63H64.5V53.5H55V46.5H64.5Z",
  "--+": "M14 46.5H31V53.5H14ZM37 46.5H54V53.5H37ZM70.5 38H77.5V46.5H86V53.5H77.5V62H70.5V53.5H62V46.5H70.5Z",
  "~":   "M 65.306 68.132 C 62.418 68.132 59.608 67.221 56.876 65.4 C 54.145 63.579 51.648 60.659 49.388 56.641 C 47.441 60.283 45.243 63.061 42.794 64.977 C 40.345 66.892 37.582 67.849 34.505 67.849 C 31.805 67.849 29.356 67.127 27.159 65.683 C 24.961 64.239 23.218 62.182 21.931 59.514 C 20.644 56.845 20 53.689 20 50.047 C 20 46.593 20.612 43.501 21.837 40.77 C 23.061 38.038 24.788 35.871 27.018 34.271 C 29.247 32.669 31.837 31.868 34.788 31.868 C 37.677 31.868 40.502 32.732 43.265 34.459 C 46.028 36.185 48.477 39.058 50.612 43.077 C 52.559 39.435 54.741 36.703 57.159 34.882 C 59.576 33.061 62.323 32.151 65.4 32.151 C 69.733 32.151 73.25 33.783 75.95 37.049 C 78.65 40.314 80 44.553 80 49.765 C 80 53.218 79.388 56.327 78.164 59.089 C 76.939 61.852 75.228 64.05 73.03 65.683 C 70.832 67.316 68.257 68.132 65.306 68.132 Z M 34.694 61.538 C 37.017 61.538 39.105 60.581 40.958 58.666 C 42.81 56.751 44.615 53.815 46.374 49.859 C 44.804 45.965 43.093 43.046 41.241 41.099 C 39.388 39.152 37.268 38.179 34.882 38.179 C 32.182 38.179 30.047 39.341 28.477 41.664 C 26.907 43.987 26.122 46.782 26.122 50.047 C 26.122 53.124 26.86 55.809 28.336 58.101 C 29.812 60.393 31.931 61.538 34.694 61.538 Z M 65.024 61.821 C 67.786 61.821 69.969 60.675 71.57 58.384 C 73.171 56.091 73.972 53.344 73.972 50.141 C 73.972 46.813 73.155 44.035 71.523 41.806 C 69.89 39.576 67.755 38.462 65.118 38.462 C 62.857 38.462 60.832 39.419 59.043 41.335 C 57.253 43.25 55.447 46.185 53.626 50.141 C 55.259 54.035 56.986 56.954 58.807 58.901 C 60.628 60.848 62.7 61.821 65.024 61.821 Z",
  "N":   "M31 75V25H39L62 63.33V25H69V75H61L38 36.67V75Z",
};

/**
 * Resolve PGN NAG list -> { sym, color, cls, isQuality } with move-quality taking precedence
 * over position evaluation (matching En Croissant & SCID 5.2).
 */
function resolveNagBadge(nags) {
  if (!nags || !nags.length) return null;
  for (const n of nags) {
    const q = NAG_MOVE_QUALITY[n];
    if (q) return { sym: q.sym, color: q.color, cls: q.cls, isQuality: true };
  }
  for (const n of nags) {
    const sym = NAG_EVAL_MAP[n];
    if (sym && NAG_GLYPH_PATHS[sym]) {
      return { sym, color: NAG_EVAL_COLOR, cls: "nag-eval", isQuality: false };
    }
  }
  return null;
}

window.resolveNagBadge = resolveNagBadge;

// King-then-rook castling: "<king square><rook square>" -> the king's real destination
const CASTLE_BY_ROOK_SQUARE = { e1h1: "g1", e1a1: "c1", e8h8: "g8", e8a8: "c8" };

class SoundFX {
  // Normalized so 100% reaches ~-1.5 dBFS (matching Lichess/desktop apps, protected by the
  // safety limiter) and 50% sits ~9.6 dB below peak via a perceptual ^1.6 taper.
  static GAIN_CALIBRATION = 4.2;
  static VOLUME_EXPONENT = 1.6;

  constructor() {
    this.enabled = true;
    this.volume = 50; // 0..100
    this._ctx = null;
    this._masterGain = null;
    this._limiter = null;
    this._noiseBuf = null;
  }

  _volumeGain(vol = this.volume) {
    const v = Math.max(0, Math.min(100, Number(vol) || 0));
    return v <= 0 ? 0.00001 : Math.pow(v / 100, SoundFX.VOLUME_EXPONENT) * SoundFX.GAIN_CALIBRATION;
  }

  setVolume(vol) {
    const v = Math.max(0, Math.min(100, Math.round(Number(vol) || 0)));
    this.volume = v;
    if (this._masterGain && this._ctx) {
      this._masterGain.gain.setTargetAtTime(this._volumeGain(v), this._ctx.currentTime, 0.015);
    }
  }

  filePan(uci, flipped = false) {
    if (!uci || uci.length < 4) return 0;
    const f = FILES.indexOf(uci[2]);
    if (f < 0) return 0;
    const pan = ((f - 3.5) / 3.5) * 0.18;
    return flipped ? -pan : pan;
  }

  _hPitch() {
    return 1 + (Math.random() * 2 - 1) * 0.04;
  }

  _hGain() {
    return 1 + (Math.random() * 2 - 1) * 0.07;
  }

  _getCtx(force = false) {
    if (!force && (!this.enabled || this.volume <= 0)) return null;
    if (!this._ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this._ctx = new AC();
      this._masterGain = this._ctx.createGain();
      this._masterGain.gain.setValueAtTime(this._volumeGain(), this._ctx.currentTime);
      if (this._ctx.createDynamicsCompressor) {
        this._limiter = this._ctx.createDynamicsCompressor();
        this._limiter.threshold.setValueAtTime(-2, this._ctx.currentTime);
        this._limiter.knee.setValueAtTime(6, this._ctx.currentTime);
        this._limiter.ratio.setValueAtTime(12, this._ctx.currentTime);
        this._limiter.attack.setValueAtTime(0.002, this._ctx.currentTime);
        this._limiter.release.setValueAtTime(0.08, this._ctx.currentTime);
        this._masterGain.connect(this._limiter);
        this._limiter.connect(this._ctx.destination);
      } else {
        this._masterGain.connect(this._ctx.destination);
      }
    }
    if (this._ctx.state === "suspended") {
      this._ctx.resume().catch(() => {});
    }
    return this._ctx;
  }

  _makeDest(ctx, pan = 0, outNode = null) {
    const dest = outNode || this._masterGain || ctx.destination;
    if (!pan || !ctx.createStereoPanner) return dest;
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-0.20, Math.min(0.20, pan));
    panner.connect(dest);
    return panner;
  }

  _getNoiseBuffer(ctx) {
    if (this._noiseBuf && this._noiseBuf.sampleRate === ctx.sampleRate) return this._noiseBuf;
    const len = Math.floor(ctx.sampleRate * 0.3);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this._noiseBuf = buf;
    return buf;
  }

  _tone(opts, ctxOverride = null, outNode = null) {
    const ctx = ctxOverride || this._getCtx();
    if (!ctx) return;
    const {
      freq, freqEnd = null, dur = 0.08, type = "sine", gain = 0.1,
      delay = 0, attack = 0.004, lpf = null, pan = 0,
    } = opts;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (freqEnd) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), now + dur);
    }
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(gain, now + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    let tail = osc;
    if (lpf) {
      const flt = ctx.createBiquadFilter();
      flt.type = "lowpass";
      flt.frequency.setValueAtTime(lpf, now);
      tail.connect(flt);
      tail = flt;
    }
    tail.connect(g);
    g.connect(this._makeDest(ctx, pan, outNode));
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  _noiseBurst(opts, ctxOverride = null, outNode = null) {
    const ctx = ctxOverride || this._getCtx();
    if (!ctx) return;
    const {
      dur = 0.03, filterType = "bandpass", freq = 1000, q = 1.5,
      gain = 0.12, delay = 0, attack = 0.0015, pan = 0,
    } = opts;
    const now = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this._getNoiseBuffer(ctx);
    const flt = ctx.createBiquadFilter();
    flt.type = filterType;
    flt.frequency.setValueAtTime(freq, now);
    flt.Q.setValueAtTime(q, now);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(gain, now + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    src.connect(flt);
    flt.connect(g);
    g.connect(this._makeDest(ctx, pan, outNode));
    src.start(now);
    src.stop(now + dur + 0.02);
  }

  // Warm wooden marimba / acoustic mallet pluck (fundamental + fast-decaying 2nd partial + wood click)
  _mallet(freq, dur, gain, delay = 0, lpf = 2200, pan = 0, ctxOverride = null, outNode = null) {
    this._tone({ freq, dur, type: "sine", gain, delay, attack: 0.003, lpf, pan }, ctxOverride, outNode);
    this._tone({ freq: freq * 2, dur: dur * 0.42, type: "sine", gain: gain * 0.24, delay, attack: 0.002, lpf, pan }, ctxOverride, outNode);
    this._noiseBurst({ dur: 0.012, filterType: "bandpass", freq: Math.min(2600, freq * 3), q: 2.2, gain: gain * 0.28, delay, attack: 0.001, pan }, ctxOverride, outNode);
  }

  move(pan = 0) {
    const p = this._hPitch();
    const g = this._hGain();
    this._tone({ freq: 182 * p, freqEnd: 66 * p, dur: 0.065, type: "sine", gain: 0.24 * g, attack: 0.0025, lpf: 1200, pan });
    this._noiseBurst({ dur: 0.022, filterType: "bandpass", freq: 920 * p, q: 2.0, gain: 0.14 * g, attack: 0.001, pan });
  }

  capture(pan = 0) {
    const p = this._hPitch();
    const g = this._hGain();
    this._noiseBurst({ dur: 0.024, filterType: "bandpass", freq: 1480 * p, q: 1.4, gain: 0.28 * g, attack: 0.001, pan });
    this._tone({ freq: 195 * p, freqEnd: 74 * p, dur: 0.075, type: "triangle", gain: 0.22 * g, attack: 0.0025, lpf: 1400, pan });
    this._tone({ freq: 410 * p, freqEnd: 175 * p, dur: 0.026, type: "sine", gain: 0.09 * g, attack: 0.0015, pan });
  }

  check(isCapture = false, pan = 0) {
    if (isCapture) this.capture(pan);
    else this.move(pan);
    const p = this._hPitch();
    this._mallet(392 * p, 0.11, 0.11, 0.018, 1900, pan);
    this._mallet(587.33 * p, 0.17, 0.11, 0.068, 2100, pan);
  }

  correct() {
    this._mallet(587.33, 0.12, 0.10, 0, 2200);
    this._mallet(880, 0.16, 0.09, 0.065, 2200);
  }

  complete() {
    this._mallet(587.33, 0.12, 0.09, 0, 2100);
    this._mallet(739.99, 0.13, 0.095, 0.068, 2200);
    this._mallet(880, 0.24, 0.11, 0.136, 2400);
  }

  wrong() {
    const p = this._hPitch();
    this._tone({ freq: 162 * p, freqEnd: 112 * p, dur: 0.085, type: "triangle", gain: 0.17, delay: 0, attack: 0.004, lpf: 480 });
    this._noiseBurst({ dur: 0.022, filterType: "lowpass", freq: 520, q: 1.0, gain: 0.12, delay: 0 });
    this._tone({ freq: 128 * p, freqEnd: 88 * p, dur: 0.115, type: "triangle", gain: 0.18, delay: 0.082, attack: 0.004, lpf: 420 });
    this._noiseBurst({ dur: 0.025, filterType: "lowpass", freq: 440, q: 1.0, gain: 0.11, delay: 0.082 });
  }

  // Preview a move + chime at an arbitrary volume (0..100) without mutating saved volume/mute state
  preview(vol = this.volume) {
    const v = Math.max(0, Math.min(100, Number(vol) || 0));
    if (v <= 0) return;
    const ctx = this._getCtx(true);
    if (!ctx) return;
    const tempGain = ctx.createGain();
    tempGain.gain.setValueAtTime(this._volumeGain(v), ctx.currentTime);
    tempGain.connect(this._limiter || ctx.destination);
    this._tone({ freq: 182, freqEnd: 66, dur: 0.065, type: "sine", gain: 0.24, attack: 0.0025, lpf: 1200 }, ctx, tempGain);
    this._noiseBurst({ dur: 0.022, filterType: "bandpass", freq: 920, q: 2.0, gain: 0.14, attack: 0.001 }, ctx, tempGain);
    this._mallet(587.33, 0.12, 0.10, 0.13, 2200, 0, ctx, tempGain);
    this._mallet(880, 0.16, 0.09, 0.195, 2200, 0, ctx, tempGain);
  }
}

window.SoundFX = SoundFX;

function parseFenPieces(fen) {
  const map = {};
  const placement = (fen || "").split(" ")[0] || "";
  const ranks = placement.split("/");
  if (ranks.length !== 8) return map;
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of ranks[r]) {
      if (ch >= "1" && ch <= "8") {
        f += parseInt(ch, 10);
      } else {
        const sq = FILES[f] + String(8 - r);
        map[sq] = ch;
        f += 1;
      }
    }
  }
  return map;
}

class ChessBoardWidget {
  // outerRanks, outerFiles: where the coordinates go when they are set to show outside the board
  constructor(container, { onMove, outerRanks = null, outerFiles = null } = {}) {
    this.el = container;
    this.outerRanks = outerRanks;
    this.outerFiles = outerFiles;
    this.onMove = onMove || (() => {});
    this.piecesSvg = {};

    this.fen = "8/8/8/8/8/8/8/8 w - - 0 1";
    this.pieces = {};
    this.flipped = false;
    this.interactive = false;
    this.legal = {};          // { uci: san }
    this.lastMove = null;     // uci string
    this.checkSq = null;
    this.hintSq = null;
    this.arrows = [];         // [{ from, to, kind }]  kind: 'best' | 'wrong' | 'info', or { from, to, color, width, opacity }
    this.nagBadge = null;     // { sq, sym, color } | null

    this.selectedSq = null;
    this.userCircles = new Map(); // sq -> color
    this.userArrows = new Map();  // "e2e4" -> { from, to, color }

    this._drag = null;
    this._rightDrag = null;
    this._promoEl = null;

    this._buildDom();
    this._bindEvents();
  }

  setPieceSvgs(map) {
    this._cancelDrag();
    this.piecesSvg = map || {};
    this._renderPieces(true, null, true);
  }

  _buildDom() {
    this.el.innerHTML = "";
    this._pieceEls = {};
    this._overlayKey = null;
    this.sqLayer = document.createElement("div");
    this.sqLayer.className = "sq-layer";
    this.el.appendChild(this.sqLayer);

    this.pieceLayer = document.createElement("div");
    this.pieceLayer.className = "piece-layer";
    this.el.appendChild(this.pieceLayer);

    this.svgOverlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.svgOverlay.setAttribute("class", "svg-overlay");
    this.svgOverlay.setAttribute("viewBox", "0 0 800 800");
    this.el.appendChild(this.svgOverlay);

    this._squareEls = {};
    this._rebuildSquares();
  }

  _rebuildSquares() {
    this.sqLayer.innerHTML = "";
    this._squareEls = {};
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const fileIdx = this.flipped ? 7 - col : col;
        const rankIdx = this.flipped ? row : 7 - row;
        const sqName = FILES[fileIdx] + String(rankIdx + 1);
        const isLight = (fileIdx + rankIdx) % 2 === 1;
        const div = document.createElement("div");
        div.className = `sq ${isLight ? "light" : "dark"}`;
        div.dataset.sq = sqName;
        if (col === 0) {
          const rLbl = document.createElement("span");
          rLbl.className = "coord-rank";
          rLbl.textContent = String(rankIdx + 1);
          div.appendChild(rLbl);
        }
        if (row === 7) {
          const fLbl = document.createElement("span");
          fLbl.className = "coord-file";
          fLbl.textContent = FILES[fileIdx];
          div.appendChild(fLbl);
        }
        this.sqLayer.appendChild(div);
        this._squareEls[sqName] = div;
      }
    }
    this._renderOuterCoords();
  }

  _renderOuterCoords() {
    const ranksEl = this.outerRanks;
    const filesEl = this.outerFiles;
    if (ranksEl) {
      const ranks = this.flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
      ranksEl.innerHTML = ranks.map((r) => `<span>${r}</span>`).join("");
    }
    if (filesEl) {
      const files = this.flipped ? [...FILES].reverse() : [...FILES];
      filesEl.innerHTML = files.map((f) => `<span>${f}</span>`).join("");
    }
  }

  _sqToColRow(sq) {
    const fileIdx = FILES.indexOf(sq[0]);
    const rankIdx = parseInt(sq[1], 10) - 1;
    const col = this.flipped ? 7 - fileIdx : fileIdx;
    const row = this.flipped ? rankIdx : 7 - rankIdx;
    return [col, row];
  }

  _clientToSq(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
    const col = Math.floor((x / rect.width) * 8);
    const row = Math.floor((y / rect.height) * 8);
    const fileIdx = this.flipped ? 7 - col : col;
    const rankIdx = this.flipped ? row : 7 - row;
    return FILES[fileIdx] + String(rankIdx + 1);
  }

  show({
    fen,
    flipped = null,
    interactive = false,
    legal = {},
    lastMove = null,
    checkSq = null,
    hintSq = null,
    arrows = [],
    nagBadge = null,    // optional { sq, sym, color }
    animateFrom = null, // optional { from, to } to smoothly slide piece into new position
    clearDrawings = true,
  }) {
    this._cancelPromotion();
    this._cancelDrag();

    const orientationChanged = flipped !== null && flipped !== this.flipped;
    if (flipped !== null) this.flipped = flipped;
    if (orientationChanged) this._rebuildSquares();

    this.fen = fen;
    this.pieces = parseFenPieces(fen);
    this.interactive = interactive;
    this.legal = legal || {};
    this.lastMove = lastMove || null;
    this.checkSq = checkSq || null;
    this.hintSq = hintSq || null;
    this.arrows = arrows || [];
    this.nagBadge = nagBadge || null;
    this.selectedSq = null;

    if (clearDrawings) {
      this.userCircles.clear();
      this.userArrows.clear();
    }

    this._renderSquares();
    this._renderPieces(orientationChanged || !animateFrom, animateFrom, orientationChanged);
    this._renderOverlay();
  }

  flip() {
    this.flipped = !this.flipped;
    this._cancelPromotion();
    this._cancelDrag();
    this._rebuildSquares();
    this._renderSquares();
    this._renderPieces(true, null, true);
    this._renderOverlay();
  }

  setHint(sq) {
    this.hintSq = sq;
    this._renderSquares();
  }

  clearUserDrawings() {
    if (this.userCircles.size || this.userArrows.size) {
      this.userCircles.clear();
      this.userArrows.clear();
      this._renderOverlay();
    }
  }

  // Stop accepting moves without redrawing the position (used while the next item loads)
  lock() {
    this._cancelPromotion();
    this._cancelDrag();
    this.interactive = false;
    this.selectedSq = null;
    this._renderSquares();
  }

  // Moving the king onto its own rook castles (as in most chess GUIs), if castling that way is legal
  _castleTarget(fromSq, toSq) {
    const piece = this.pieces[fromSq];
    if (piece !== "K" && piece !== "k") return null;
    const kingTo = CASTLE_BY_ROOK_SQUARE[fromSq + toSq];
    return kingTo && this.legal[fromSq + kingTo] ? kingTo : null;
  }

  _legalTargetsFrom(fromSq) {
    const targets = new Set();
    for (const uci of Object.keys(this.legal)) {
      if (uci.startsWith(fromSq)) {
        targets.add(uci.slice(2, 4));
      }
    }
    return targets;
  }

  _renderSquares() {
    const lastFrom = this.lastMove ? this.lastMove.slice(0, 2) : null;
    const lastTo = this.lastMove ? this.lastMove.slice(2, 4) : null;
    const targets = this.selectedSq ? this._legalTargetsFrom(this.selectedSq) : new Set();

    for (const [sq, el] of Object.entries(this._squareEls)) {
      el.classList.toggle("last-move", sq === lastFrom || sq === lastTo);
      el.classList.toggle("selected", sq === this.selectedSq);
      el.classList.toggle("in-check", sq === this.checkSq);
      el.classList.toggle("hint-sq", sq === this.hintSq);
      const isTarget = targets.has(sq);
      const hasPiece = Boolean(this.pieces[sq]);
      el.classList.toggle("legal-quiet", isTarget && !hasPiece);
      el.classList.toggle("legal-capture", isTarget && hasPiece);
    }
  }

  _createPieceNode(sym, sq) {
    const div = document.createElement("div");
    div.className = "piece-node";
    div.dataset.sq = sq;
    div.dataset.sym = sym;
    div.innerHTML = this.piecesSvg[sym] || "";
    const [col, row] = this._sqToColRow(sq);
    div.style.left = `${col * 12.5}%`;
    div.style.top = `${row * 12.5}%`;
    div.style.transform = "";
    return div;
  }

  _renderPieces(instant = true, animateFrom = null, forceRebuild = false) {
    const animTo = !instant && animateFrom ? animateFrom.to : null;
    const animFrom = !instant && animateFrom ? animateFrom.from : null;

    if (forceRebuild || !this._pieceEls) {
      this.pieceLayer.innerHTML = "";
      this._pieceEls = {};
    }

    // Reconcile pieces by square so unchanged SVG nodes stay in place instead of wiping and
    // re-parsing all 32 inline SVGs on every move
    for (const [sq, el] of Object.entries(this._pieceEls)) {
      const sym = this.pieces[sq];
      const keep = sym && el.dataset.sym === sym && sq !== animTo
        && !el.classList.contains("gliding") && !el.style.transform
        && !el.dataset.dragged && !el.dataset.captured;
      if (!keep) {
        el.remove();
        delete this._pieceEls[sq];
      }
    }

    for (const [sq, sym] of Object.entries(this.pieces)) {
      if (this._pieceEls[sq]) continue;
      const node = this._createPieceNode(sym, sq);
      this.pieceLayer.appendChild(node);
      this._pieceEls[sq] = node;

      if (sq === animTo && animFrom) {
        const [fromCol, fromRow] = this._sqToColRow(animFrom);
        const [toCol, toRow] = this._sqToColRow(sq);
        const dx = (fromCol - toCol) * 100;
        const dy = (fromRow - toRow) * 100;
        if (dx || dy) {
          node.style.transform = `translate(${dx}%, ${dy}%)`;
          // Force layout, then smoothly glide to 0,0 and clear transform when settled so SVG renders natively crisp
          void node.offsetWidth;
          node.classList.add("gliding");
          node.style.transform = "translate(0%, 0%)";
          node.addEventListener("transitionend", () => {
            node.classList.remove("gliding");
            node.style.transform = "";
          }, { once: true });
        }
      }
    }
  }

  _overlaySignature() {
    return JSON.stringify([
      this.flipped,
      [...this.userCircles],
      [...this.userArrows],
      this.arrows,
      this.nagBadge,
    ]);
  }

  _renderOverlay(force = false) {
    const key = this._overlaySignature();
    if (!force && key === this._overlayKey) return;
    this._overlayKey = key;

    const ns = "http://www.w3.org/2000/svg";
    this.svgOverlay.innerHTML = "";

    const sqCenter = (sq) => {
      const [col, row] = this._sqToColRow(sq);
      return [col * 100 + 50, row * 100 + 50];
    };

    // User right-click circles
    for (const [sq, color] of this.userCircles.entries()) {
      const [cx, cy] = sqCenter(sq);
      const circle = document.createElementNS(ns, "circle");
      circle.setAttribute("cx", cx);
      circle.setAttribute("cy", cy);
      circle.setAttribute("r", "43");
      circle.setAttribute("fill", "none");
      circle.setAttribute("stroke", color);
      circle.setAttribute("stroke-width", "7");
      this.svgOverlay.appendChild(circle);
    }

    const drawArrow = (from, to, color, opacity = 0.84, width = 14) => {
      const [x1, y1] = sqCenter(from);
      const [x2, y2] = sqCenter(to);
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return;
      const ux = dx / dist;
      const uy = dy / dist;
      const startX = x1 + ux * 18;
      const startY = y1 + uy * 18;
      const tipX = x2 - ux * 12;
      const tipY = y2 - uy * 12;
      const headLen = 14 + width;
      const headW = 7 + width * 0.86;
      const baseX = tipX - ux * headLen;
      const baseY = tipY - uy * headLen;
      const px = -uy;
      const py = ux;

      const g = document.createElementNS(ns, "g");
      g.setAttribute("opacity", String(opacity));

      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", startX);
      line.setAttribute("y1", startY);
      line.setAttribute("x2", baseX);
      line.setAttribute("y2", baseY);
      line.style.stroke = color; // as a style, so it can be one of the theme's variables
      line.setAttribute("stroke-width", String(width));
      line.setAttribute("stroke-linecap", "round");
      g.appendChild(line);

      const poly = document.createElementNS(ns, "polygon");
      const pts = [
        `${tipX},${tipY}`,
        `${baseX + px * headW},${baseY + py * headW}`,
        `${baseX - px * headW},${baseY - py * headW}`,
      ].join(" ");
      poly.setAttribute("points", pts);
      poly.style.fill = color;
      g.appendChild(poly);

      this.svgOverlay.appendChild(g);
    };

    // User right-click arrows
    for (const arr of this.userArrows.values()) {
      drawArrow(arr.from, arr.to, arr.color, 0.78);
    }

    // System arrows (best / wrong / info / warn)
    const palette = {
      best: "#22c55e",
      wrong: "#ef4444",
      info: "#3b82f6",
      warn: "#f59e0b",
    };
    for (const arr of this.arrows) {
      drawArrow(arr.from, arr.to, arr.color || palette[arr.kind] || palette.info, arr.opacity ?? 0.86, arr.width);
    }

    // Move-quality or position-evaluation SVG circle badge (SCID 5.2 / En Croissant style)
    if (this.nagBadge && this.nagBadge.sq && NAG_GLYPH_PATHS[this.nagBadge.sym]) {
      const [col, row] = this._sqToColRow(this.nagBadge.sq);
      const r = 21; // diameter 42 in 800-unit board space (~42% of square)
      let cx = col * 100 + 96;
      let cy = row * 100 + 4;
      if (cx + r + 2 > 800) cx = 800 - r - 2;
      if (cy - r - 2 < 0) cy = r + 2;

      const scale = (2 * r) / 100;
      const g = document.createElementNS(ns, "g");
      g.setAttribute("transform", `translate(${cx - r}, ${cy - r}) scale(${scale})`);

      const shadow = document.createElementNS(ns, "circle");
      shadow.setAttribute("cx", "50");
      shadow.setAttribute("cy", "53");
      shadow.setAttribute("r", "47");
      shadow.setAttribute("fill", "#000000");
      shadow.setAttribute("fill-opacity", "0.32");
      g.appendChild(shadow);

      const bg = document.createElementNS(ns, "circle");
      bg.setAttribute("cx", "50");
      bg.setAttribute("cy", "50");
      bg.setAttribute("r", "47");
      bg.setAttribute("fill", this.nagBadge.color || NAG_EVAL_COLOR);
      g.appendChild(bg);

      const glyphG = document.createElementNS(ns, "g");
      glyphG.setAttribute("transform", "translate(50 50) scale(0.94) translate(-50 -50)");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("fill", "#ffffff");
      path.setAttribute("d", NAG_GLYPH_PATHS[this.nagBadge.sym]);
      glyphG.appendChild(path);
      g.appendChild(glyphG);

      this.svgOverlay.appendChild(g);
    }
  }

  // ------------------------------------------------------------- interactions
  _bindEvents() {
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.el.addEventListener("pointerdown", (e) => this._onPointerDown(e));
    window.addEventListener("pointermove", (e) => this._onPointerMove(e));
    window.addEventListener("pointerup", (e) => this._onPointerUp(e));
    window.addEventListener("pointercancel", () => this._cancelDrag());
  }

  _drawColorForEvent(e) {
    if (e.shiftKey) return "rgba(239, 68, 68, 0.82)";
    if (e.altKey) return "rgba(59, 130, 246, 0.82)";
    if (e.ctrlKey) return "rgba(245, 158, 11, 0.82)";
    return "rgba(34, 197, 94, 0.82)";
  }

  _onPointerDown(e) {
    if (this._promoEl) return;

    const sq = this._clientToSq(e.clientX, e.clientY);
    if (!sq) return;

    // Right-click calculation arrows & circles
    if (e.button === 2) {
      this._rightDrag = { from: sq, color: this._drawColorForEvent(e) };
      return;
    }
    if (e.button !== 0) return;

    // Left click clears calculation drawings
    this.clearUserDrawings();

    if (!this.interactive) return;

    // If a piece is already selected and user clicked a legal target square, play it!
    if (this.selectedSq && this._legalTargetsFrom(this.selectedSq).has(sq)) {
      this._commitAttempt(this.selectedSq, sq);
      return;
    }
    const castleTo = this.selectedSq && this._castleTarget(this.selectedSq, sq);
    if (castleTo) {
      this._commitAttempt(this.selectedSq, castleTo);
      return;
    }

    // Otherwise check if clicked square has legal moves
    const targets = this._legalTargetsFrom(sq);
    if (targets.size > 0) {
      const pieceEl = this._pieceEls[sq];
      if (pieceEl?.dataset.dragged) return;
      this.selectedSq = sq;
      this._renderSquares();
      if (pieceEl) {
        pieceEl.classList.remove("gliding");
        pieceEl.style.transform = "";
        this._drag = {
          from: sq,
          pieceEl,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
        };
      }
    } else {
      this.selectedSq = null;
      this._renderSquares();
    }
  }

  _onPointerMove(e) {
    if (!this._drag) return;
    const dx = e.clientX - this._drag.startX;
    const dy = e.clientY - this._drag.startY;
    if (!this._drag.moved && Math.hypot(dx, dy) > 4) {
      this._drag.moved = true;
      this._drag.pieceEl.classList.add("dragging");
    }
    if (this._drag.moved) {
      const rect = this.el.getBoundingClientRect();
      const [origCol, origRow] = this._sqToColRow(this._drag.from);
      const sqW = rect.width / 8;
      const sqH = rect.height / 8;
      const origX = origCol * sqW + sqW / 2;
      const origY = origRow * sqH + sqH / 2;
      const dx = (e.clientX - rect.left) - origX;
      const dy = (e.clientY - rect.top) - origY;
      this._drag.pieceEl.style.transform = `translate(${dx}px, ${dy}px) scale(1.06)`;
    }
  }

  _onPointerUp(e) {
    if (e.button === 2 && this._rightDrag) {
      const to = this._clientToSq(e.clientX, e.clientY);
      const { from, color } = this._rightDrag;
      this._rightDrag = null;
      if (to) {
        if (to === from) {
          if (this.userCircles.get(from) === color) this.userCircles.delete(from);
          else this.userCircles.set(from, color);
        } else {
          const key = from + to;
          if (this.userArrows.has(key) && this.userArrows.get(key).color === color) {
            this.userArrows.delete(key);
          } else {
            this.userArrows.set(key, { from, to, color });
          }
        }
        this._renderOverlay();
      }
      return;
    }

    if (e.button !== 0 || !this._drag) return;
    const drag = this._drag;
    this._drag = null;

    if (!drag.moved) return;

    drag.pieceEl.classList.remove("dragging");
    drag.pieceEl.style.transform = "";
    const dropSq = this._clientToSq(e.clientX, e.clientY);
    const castleTo = dropSq && this._castleTarget(drag.from, dropSq);
    const targetSq = dropSq && this._legalTargetsFrom(drag.from).has(dropSq) ? dropSq : castleTo;
    if (targetSq) {
      // Snap cleanly to the destination square at scale 1 with no lingering GPU transform while
      // async callers (e.g. Explorer) fetch the next position; hide any captured piece so it never
      // paints over the capturing piece, and keep promotions on their origin square so cancelling
      // the promotion picker leaves the pawn cleanly in place
      if (!this.legal[drag.from + targetSq + "q"]) {
        const captured = this._pieceEls[targetSq];
        if (captured && captured !== drag.pieceEl) {
          captured.style.visibility = "hidden";
          captured.dataset.captured = "1";
        }
        const [col, row] = this._sqToColRow(targetSq);
        drag.pieceEl.style.left = `${col * 12.5}%`;
        drag.pieceEl.style.top = `${row * 12.5}%`;
        drag.pieceEl.dataset.dragged = "1";
      }
      this._commitAttempt(drag.from, targetSq);
    }
  }

  _cancelDrag() {
    if (this._drag) {
      this._drag.pieceEl.classList.remove("dragging");
      this._drag.pieceEl.style.transform = "";
      this._drag = null;
    }
  }

  _commitAttempt(fromSq, toSq) {
    const base = fromSq + toSq;
    // Check if this move is a pawn promotion
    if (this.legal[base + "q"]) {
      this._openPromotionPicker(fromSq, toSq);
      return;
    }
    if (this.legal[base]) {
      this.selectedSq = null;
      this._renderSquares();
      this.onMove(base, this.legal[base]);
    }
  }

  _openPromotionPicker(fromSq, toSq) {
    this._cancelPromotion();
    const isWhite = (this.pieces[fromSq] || "P") === "P";
    const [col, row] = this._sqToColRow(toSq);
    const step = row === 0 ? 1 : -1;

    const backdrop = document.createElement("div");
    backdrop.className = "promo-backdrop";
    backdrop.addEventListener("click", () => this._cancelPromotion());

    PROMO_ORDER.forEach((p, idx) => {
      const sym = isWhite ? p.toUpperCase() : p;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "promo-choice";
      btn.title = "Promote the pawn to a " + ({q:"queen", r:"rook", b:"bishop", n:"knight"})[p];
      btn.setAttribute("aria-label", btn.title);
      btn.style.left = `${col * 12.5}%`;
      btn.style.top = `${(row + idx * step) * 12.5}%`;
      btn.innerHTML = this.piecesSvg[sym] || p.toUpperCase();
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const uci = fromSq + toSq + p;
        this._cancelPromotion();
        this.selectedSq = null;
        this._renderSquares();
        this.onMove(uci, this.legal[uci]);
      });
      backdrop.appendChild(btn);
    });

    this.el.appendChild(backdrop);
    this._promoEl = backdrop;
  }

  _cancelPromotion() {
    if (this._promoEl) {
      this._promoEl.remove();
      this._promoEl = null;
    }
  }
}

window.ChessBoardWidget = ChessBoardWidget;
