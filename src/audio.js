// Audio: plays the BGM / SFX files found from the manifest through WebAudio (BGM looped seamlessly at
// assets/audio/loops.json points), else a chiptune stand-in so every hook point is audible.
const PENTA = [0, 2, 4, 7, 9];
const THEMES = {
  'bgm-strategy': { root: 57, tempo: 0.28, wave: 'triangle', pattern: [0, 2, 4, 2, 3, 4, 2, 1, 0, 1, 2, 4, 3, 2, 1, 0] },
  'bgm-battle': { root: 52, tempo: 0.17, wave: 'square', pattern: [0, 0, 2, 3, 4, 3, 2, 0, 1, 1, 3, 4, 5, 4, 3, 1] },
  'bgm-skirmish': { root: 50, tempo: 0.12, wave: 'sawtooth', pattern: [0, 3, 0, 4, 0, 3, 5, 4] },
};

// Music sets the player can pick, told apart by folder. The generated score (新编) was dropped on 2026-11-03: the
// manifest no longer lists it, and without either folder the chiptune stand-ins play.
const SETS = [['remix', 'Remix', /\/audio\/remix\//], ['original', '原版', /\/audio\/original\//]];
const LOOPS_WAIT = 2000;  // ms a decoded track waits for loops.json before playing without it
// A slider's 0–1 as gain: squared, so its travel is heard evenly (loudness goes about with the log of the gain;
// a linear slider changes little over most of its range and drops away at the bottom).
const level = (v) => v * v;
// Hits and steps come again and again: each plays a shade higher or lower and louder or softer (±3%, ±1.5 dB)
// so a run of them does not sound like one sample on repeat.
const VARIED = new Set(['sfx-clash', 'sfx-step', 'sfx-duel-ride', 'sfx-duel-swing', 'sfx-volley-land']);
const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch {} return null; };

export class Audio {
  constructor(files, music = {}) {
    this.files = files; this.music = music; this.ctx = null; this.bgm = null; this.bgmKey = null; this.muted = store('hd2d-muted') === '1'; this.cache = {}; this.bufs = new Map();
    this.sets = SETS.filter(([, , re]) => (music['bgm-strategy'] || []).some((u) => re.test(u))).map(([id, label]) => ({ id, label }));
    this.set = this.sets.find((t) => t.id === store('hd2d-music'))?.id ?? this.sets[0]?.id;
    this.volume = Math.min(1, Math.max(0, Number(store('hd2d-music-volume') ?? 1)));
    this.sfxVolume = Math.min(1, Math.max(0, Number(store('hd2d-sfx-volume') ?? 1)));
    // Loop points per file from tools/bgm_loops.py: the songs fade out and the NSF renders stop mid-phrase.
    // Never let this metadata hold the music back: a track that is ready before it plays whole-file looped.
    this.loopData = null;
    this.loops = fetch('assets/audio/loops.json').then((r) => r.json()).catch(() => ({})).then((d) => (this.loopData = d));
  }

  // The context is made as soon as music is asked for: it runs at once where autoplay is allowed (desktop),
  // else it waits suspended (and the music with it) until the first gesture calls unlock.
  ensureCtx() {
    if (this.ctx) return;
    this.ctx = new AudioContext();
    this.master = this.ctx.createGain(); this.master.gain.value = this.muted ? 0 : 0.5; this.master.connect(this.ctx.destination);
    this.musicGain = this.ctx.createGain(); this.musicGain.gain.value = 0.9 * level(this.volume); this.musicGain.connect(this.master);
    this.sfxGain = this.ctx.createGain(); this.sfxGain.gain.value = level(this.sfxVolume); this.sfxGain.connect(this.master); // every sound effect, under its own slider
  }

  // Start the context again when it is not running, whatever the browser calls why: 'suspended' (autoplay, the page hidden),
  // or iOS Safari's 'interrupted', where a page back from the background stays until it is resumed from a touch; a check for
  // 'suspended' alone left it silent until the game was restarted (我还在线@bilibili, 2026-11-16).
  wake() { if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') this.ctx.resume().catch(() => {}); }

  unlock() {
    this.ensureCtx();
    this.wake();
    if (this.bgmKey && !this.bgm) { const k = this.bgmKey; this.bgmKey = null; this.playBgm(k); }
  }

  // 声音 开／关 is the player's and outlives a reload (读取记录 reloads the page), as the volume and the music set do. keep: false
  // (?mute, for tools and tests) silences this page only.
  setMuted(m, { keep = true } = {}) { this.muted = m; if (keep) store('hd2d-muted', m ? '1' : '0'); if (this.master) this.master.gain.value = m ? 0 : 0.5; }
  setVolume(v) { this.volume = v; store('hd2d-music-volume', String(v)); if (this.musicGain) this.musicGain.gain.setTargetAtTime(0.9 * level(v), this.ctx.currentTime, 0.03); }
  setSfxVolume(v) { this.sfxVolume = v; store('hd2d-sfx-volume', String(v)); if (this.sfxGain) this.sfxGain.gain.setTargetAtTime(level(v), this.ctx.currentTime, 0.03); }
  setMusicSet(id) {
    this.set = id; store('hd2d-music', id);
    if (this.bgmKey) { const k = this.bgmKey; this.stopBgm(); this.playBgm(k); }  // versions differ in form: start over
  }

  url(key) {
    const re = SETS.find(([id]) => id === this.set)?.[2];
    return (re && (this.music[key] || []).find((u) => re.test(u))) || this.files[key];
  }

  playBgm(key) {
    if (this.bgmKey === key && this.bgm) return;
    this.stopCue(); this.stopBgm(); this.bgmKey = key;
    const url = this.url(key);
    if (url) {
      this.ensureCtx();
      this.wake();
      const bgm = this.bgm = { key };
      // The chosen version first, then any other that exists. If none loads, the slot is left empty with the
      // key kept, so the next gesture (unlock) or the next playBgm of this key tries again.
      const tries = [url, ...(this.music[key] || []).filter((u) => u !== url)];
      const load = (n) => this.loopBuffer(tries[n]).catch((e) => {
        console.warn(`BGM ${tries[n]}: ${e?.message || e}`);
        if (this.bgm === bgm && n + 1 < tries.length) return load(n + 1);
        throw e;
      });
      load(0).then((buf) => {
        if (this.bgm !== bgm) return;
        bgm.buf = buf;
        this.startBgm(bgm, 0);
      }).catch(() => { if (this.bgm === bgm) this.bgm = null; });
      return;
    }
    const th = THEMES[key]; if (!th || !this.ctx) return;
    let i = 0;
    const tick = () => {
      const deg = th.pattern[i % th.pattern.length]; i++;
      const midi = th.root + 12 * Math.floor(deg / 5) + PENTA[deg % 5];
      this.tone(midi, th.tempo * 0.9, th.wave, 0.07);
      if (i % 4 === 1) this.tone(th.root - 12, th.tempo * 3.5, 'triangle', 0.09);
    };
    this.bgm = { timer: setInterval(tick, th.tempo * 1000) };
  }

  // Intro, body and the blend that closes the loop, laid out once so the source loops sample-exact:
  // x[0:B] then x[B:B+X] fading out over x[A:A+X] fading in ('head' loops keep the opening at full level),
  // looping [A+X, B+X]. Files without loop points loop whole, as before. A few decoded tracks are kept.
  async loopBuffer(url) {
    if (this.bufs.has(url)) { const b = this.bufs.get(url); this.bufs.delete(url); this.bufs.set(url, b); return b; }
    const data = await fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); });
    const loops = this.loopData ?? (await Promise.race([this.loops, new Promise((r) => setTimeout(r, LOOPS_WAIT))])) ?? null;
    const x = await this.ctx.decodeAudioData(data), sr = x.sampleRate, L = loops?.[url];
    let out = { buf: x, start: 0, end: x.duration };
    if (L) {
      const A = Math.round(L.start * sr), B = Math.round(L.end * sr), X = Math.round(L.xfade * sr);
      if (B + X <= x.length && A + X <= B) {
        const y = this.ctx.createBuffer(x.numberOfChannels, B + X, sr);
        for (let c = 0; c < x.numberOfChannels; c++) {
          const src = x.getChannelData(c), dst = y.getChannelData(c);
          dst.set(src.subarray(0, B));
          for (let i = 0; i < X; i++) { const t = (i / X) * Math.PI / 2; dst[B + i] = src[B + i] * Math.cos(t) + src[A + i] * (L.head ? 1 : Math.sin(t)); }
        }
        out = { buf: y, start: (A + X) / sr, end: (B + X) / sr };
      }
    }
    if (loops) this.bufs.set(url, out);  // built without loop points: not kept, so a later play picks them up
    while (this.bufs.size > 3) this.bufs.delete(this.bufs.keys().next().value);
    return out;
  }

  startBgm(bgm, at) {
    const { buf, start, end } = bgm.buf, src = this.ctx.createBufferSource(), gain = this.ctx.createGain();
    src.buffer = buf; src.loop = true; src.loopStart = start; src.loopEnd = end;
    src.connect(gain).connect(this.musicGain); src.start(0, Math.min(at, end - 0.01));
    Object.assign(bgm, { src, gain, t0: this.ctx.currentTime, offset: at });
  }

  // Seconds into the track (folded into the loop), or null while it is not sounding yet.
  bgmTime() {
    const b = this.bgm; if (!b?.src) return null;
    const p = b.offset + this.ctx.currentTime - b.t0, { start, end } = b.buf;
    return p < end ? p : start + ((p - start) % (end - start));
  }
  bgmPlaying() { return this.ctx?.state === 'running' && this.bgmTime() != null; }
  // What the music is doing now: 'blocked' (no running context yet: autoplay refused until a gesture),
  // 'loading' (fetching or decoding), 'playing', or 'none' (no file, or every candidate failed to load).
  bgmState() {
    if (this.ctx?.state !== 'running') return 'blocked';
    const b = this.bgm;
    if (!b) return 'none';
    return b.timer || b.src ? 'playing' : 'loading';
  }

  stopBgm() {
    const b = this.bgm;
    if (b?.timer) clearInterval(b.timer);
    if (b?.src) {
      // A short fade, so a scene change never clicks or cuts a chord mid-note.
      const t = this.ctx.currentTime; b.gain.gain.setValueAtTime(1, t); b.gain.gain.linearRampToValueAtTime(0, t + 0.25); b.src.stop(t + 0.26);
    }
    this.bgm = null; this.bgmKey = null;
  }

  // A command's or an event's phrase (the original's $04D6 cues and the 计略 phrases, research/music-cues-evidence.md
  // §5): the theme stops, the phrase plays once, then the theme starts again from its first bar, as the original
  // starts its streams over after every cue rather than resuming (playtest of 2026-10-30, T13). The phrase is the
  // music set's own, else another set's. Returns false, leaving the theme alone, when there is no phrase file.
  // 原版 FC《三国志II 霸王的大陆》(1992 TOSE/Namco) 的真实音效：从原版 NSF 的 40 音轨中，
  // 用 6502 + APU(N163) 仿真离线还原出 11 个 SFX 与 6 个乐句，转成 mp3 存于 assets/audio/retro/。
  // 原版本身把少数几个音效通用复用于所有命令，这里按命令语义把它们分派给各操作，音色 100% 来自原版。
  retroCueUrl(key) {
    // 原版 FC《三国志II 霸王的大陆》音轨映射（用户逐轨试听确认，见 原版音轨全集.html）：
    //   track10 防灾 / track11 奉行·赈济·赏赐 / track13 搜索 / track14 计谋(同盟·诱纳·离间)
    //   track15 运输 / track16 出征 / track17 征兵 / track18 书馆·铁铺 / track19 势力消失。
    // 音轨由 1992 原版 NSF(TOSE/Namco) 经 6502+N163 芯片仿真离线还原，非合成音。
    const M = {
      'cue-disaster': 10,
      'cue-land': 11, 'cue-industry': 11, 'cue-town': 11, 'cue-record': 11, 'cue-income': 11,
      'cue-search': 13,
      'cue-envoy': 14, 'cue-st-fire': 14, 'cue-st-ruse': 14, 'cue-st-lure': 14, 'cue-st-trap': 14,
      'cue-transport': 15, 'cue-move': 15,
      'cue-sortie': 16, 'cue-aiwar': 16, 'cue-levelup': 16,
      'cue-conscript': 17,
      'cue-study': 18, 'cue-weapons': 18,
      'cue-historical': 19, 'cue-fall': 19,
    };
    const s = M[key];
    return s ? `assets/audio/retro/all/track${s}.mp3` : null;
  }
  cue(key) {
    this.ensureCtx();
    const theme = this.cueing?.theme ?? this.bgmKey;
    const url = this.retroCueUrl(key) || this.url(key) || this.music[key]?.[0];
    // 官方音频文件缺失时，用 2A03 芯片音色按原版重建的操作音效兜底（每个操作一句不同的短句），
    // 而不是静默跳过——这样奉行/防灾/搜索/出阵/AI攻城等各有辨识音，BGM 结束后从头恢复。
    if (!url && !this.cueNotes()[key]) return false;
    this.stopCue(); this.stopBgm();
    const cue = this.cueing = { theme };
    if (!url) {
      // 先建 cue 对象再调度音符，音源记入 cue.synth，连续操作时 stopCue 能停掉上一次尚未响完的音。
      cue.synth = this.cueSynth(key);
      cue.timer = setTimeout(() => this.cueEnded(cue), this.synthCueEnd(key));
      return true;
    }
    (this.cache[url] ||= fetch(url).then((r) => r.arrayBuffer()).then((b) => this.ctx.decodeAudioData(b))).then((buf) => {
      if (this.cueing !== cue) return;
      const s = cue.src = this.ctx.createBufferSource(); s.buffer = buf; s.connect(this.musicGain);
      s.onended = () => this.cueEnded(cue); s.start();
    }).catch(() => this.cueEnded(cue));
    return true;
  }
  // 合成 cue 的时值（毫秒）：与 cueSynth 同一句，重新推算只是为了给恢复 BGM 定时。
  synthCueEnd(key) { return (this.cueLengths?.[key] ?? 0.6) * 1000 + 40; }
  cueEnded(cue) { if (this.cueing !== cue) return; this.cueing = null; if (cue.timer) clearTimeout(cue.timer); if (cue.theme && !this.bgmKey) this.playBgm(cue.theme); }
  stopCue() { const c = this.cueing; this.cueing = null; if (c?.timer) clearTimeout(c.timer); if (c?.src) { c.src.onended = null; try { c.src.stop(); } catch {} } if (c?.synth) for (const s of c.synth) { try { s.stop(); } catch {} } }

  sfx(key) {
    if (!this.ctx) return;
    const url = this.files[key];
    if (url) {
      this.preload(key).then((b) => {
        const s = this.ctx.createBufferSource(); s.buffer = b;
        if (!VARIED.has(key)) { s.connect(this.sfxGain); s.start(); return; }
        const gv = this.ctx.createGain(); gv.gain.value = 10 ** ((Math.random() * 3 - 1.5) / 20); s.playbackRate.value = 0.97 + Math.random() * 0.06;
        s.connect(gv).connect(this.sfxGain); s.start();
      }).catch(() => {});
      return;
    }
    // sfx-select is the original's sound 90, which the ROM plays only for the 白兵 archers' volley (and, as sfx-arrow, the
    // title arrow): menu and map clicks are silent, as in the original (feedback F05, 2026-11-02: the 呲呲 on every click).
    const S = {
      'sfx-select': () => this.tone(84, 0.06, 'square', 0.08),
      'sfx-step': () => this.noise(0.05, 900, 0.12),
      'sfx-clash': () => { this.noise(0.25, 2500, 0.3); this.tone(40, 0.2, 'sawtooth', 0.1); },
      'sfx-horn': () => { this.tone(50, 0.6, 'sawtooth', 0.08); this.tone(57, 0.6, 'sawtooth', 0.05); },
      'sfx-victory': () => [0, 4, 7, 12].forEach((d, i) => setTimeout(() => this.tone(72 + d, 0.3, 'square', 0.08), i * 140)),
      'sfx-cancel': () => this.tone(60, 0.08, 'square', 0.06),
      // 升级 with no phrase file: a rising major arpeggio that rings out on the octave.
      'sfx-levelup': () => [[69, 0], [73, 110], [76, 220], [81, 330], [85, 520]].forEach(([m, t]) => setTimeout(() => this.tone(m, m === 85 ? 0.9 : 0.22, 'triangle', 0.09), t)),
      'sfx-income': () => [[67, 0], [72, 160], [76, 320], [79, 480], [84, 700]].forEach(([m, t]) => setTimeout(() => this.tone(m, m === 84 ? 0.7 : 0.18, 'triangle', 0.09), t)),
      // The title arrow: a falling whoosh like the original's slot 30, then the thud of the head in stone.
      'sfx-arrow': () => { this.sweep(2600, 420, 0.45, 'square', 0.05); this.noise(0.4, 3000, 0.06); },
      'sfx-arrow-hit': () => { this.sweep(140, 42, 0.3, 'sine', 0.45); this.noise(0.09, 1800, 0.35); },
      // 白兵 and 单挑 sounds with no original file (a build without it, --generated-music): rough stand-ins for the original's
      // 93 (arrows land), 96 (a gallop's hoofbeat), 97 (a swing), 98×3 (牵制's clash, the 秘技 chime), 104 (舍身's strike), 105 (攻击's slash).
      'sfx-volley-land': () => this.noise(0.06, 1300, 0.18),
      // 铁炮: the crack of a matchlock, then the ball's thud.
      'sfx-teppo': () => { this.noise(0.2, 1700, 0.42); this.sweep(240, 50, 0.22, 'sawtooth', 0.16); },
      'sfx-teppo-hit': () => { this.noise(0.1, 900, 0.32); this.tone(48, 0.1, 'sine', 0.18); },
      'sfx-duel-ride': () => { this.noise(0.04, 500, 0.16); setTimeout(() => this.noise(0.04, 420, 0.12), 90); },
      'sfx-duel-swing': () => { this.sweep(1800, 520, 0.18, 'square', 0.03); this.noise(0.14, 2600, 0.08); },
      'sfx-chime': () => { this.tone(88, 0.12, 'square', 0.05); this.tone(95, 0.1, 'square', 0.03); this.noise(0.08, 4000, 0.12); },
      'sfx-duel-desperate': () => { this.noise(0.35, 1800, 0.3); this.sweep(300, 60, 0.3, 'sawtooth', 0.1); },
      'sfx-duel-blow': () => { this.noise(0.22, 3000, 0.26); this.tone(45, 0.15, 'sawtooth', 0.08); },
    };
    S[key]?.();
  }

  // A decoded effect started at a time on the context's clock, for a sound a picture must land on (the boot splash's
  // chime, src/bootsplash.js); returns the source so a skip can stop it before it is heard.
  sfxAt(buf, when) {
    const s = this.ctx.createBufferSource(); s.buffer = buf; s.connect(this.sfxGain); s.start(Math.max(when, this.ctx.currentTime));
    return s;
  }

  // Decoded buffers so rapid repeats (clash, steps) overlap instead of restarting one element; also
  // fetched ahead of a cue that must land on time (the title arrow).
  preload(key) {
    const url = this.files[key];
    if (!this.ctx || !url) return Promise.resolve(null);
    return this.cache[key] ||= fetch(url).then((r) => r.arrayBuffer()).then((b) => this.ctx.decodeAudioData(b));
  }

  // sustain=false：即时起音、全程衰减（原有短促 sfx 的行为）。
  // sustain=true：快起音→保持→尾部收尾，音符饱满不"嘟"，用于按原版音色复现的操作音效。
  env(g, t, dur, vol, sustain) {
    if (!sustain) { g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur); return; }
    const a = Math.min(0.012, dur * 0.2), r = Math.min(0.05, dur * 0.4);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + a);
    g.gain.setValueAtTime(vol, t + Math.max(a, dur - r));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  }
  sweep(f0, f1, dur, wave, vol, at, sustain) {
    const t = at ?? this.ctx.currentTime, o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = wave; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    this.env(g, t, dur, vol, sustain);
    o.connect(g).connect(this.sfxGain); o.start(t); o.stop(t + dur); return o;
  }

  tone(midi, dur, wave, vol, at, sustain) {
    const t = at ?? this.ctx.currentTime, o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = wave; o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
    this.env(g, t, dur, vol, sustain);
    o.connect(g).connect(this.sfxGain); o.start(t); o.stop(t + dur); return o;
  }

  noise(dur, freq, vol, at, sustain) {
    const t = at ?? this.ctx.currentTime, n = this.ctx.sampleRate * dur, b = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
    const d = b.getChannelData(0); for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    const s = this.ctx.createBufferSource(), f = this.ctx.createBiquadFilter(), g = this.ctx.createGain();
    s.buffer = b; f.type = 'bandpass'; f.frequency.value = freq;
    this.env(g, t, dur, vol, sustain);
    s.connect(f).connect(g).connect(this.sfxGain); s.start(t); return s;
  }

  // 原版 FC《霸王的大陆》命令音效，用任天堂 2A03 的三种音色复现：方波(square)、三角波(triangle)、噪声(noise)。
  // 官方素材包从未发布这些 cue 音（只有 sfx-blast / sfx-clash 两个真实音效），故按原芯片音色重建，
  // 每个操作一句不同的短旋律，让奉行/防灾/搜索/出阵/AI攻城等各有辨识度，而不是一直只有 BGM。
  // 每个音符：[相对起始秒, 时值秒, 波形, 音高或频率, 音量]；波形 't'=tone(音高MIDI) 'n'=noise(频率) 's'=sweep(起止频率)。
  cueNotes(key) {
    // 音量统一放大到约 0.2（经 master 0.5 后约 0.1 振幅，清晰可闻）；时值 0.2~0.5s 且彼此衔接。
    const T = (at, dur, midi, wave = 'square', vol = 0.20) => [at, dur, 't', midi, wave, vol];
    const N = (at, dur, freq = 1800, vol = 0.24) => [at, dur, 'n', freq, null, vol];
    const S = (at, dur, f0, f1, wave = 'sawtooth', vol = 0.18) => [at, dur, 's', [f0, f1], wave, vol];
    return {
      // 奉行·土地：低沉三音开垦（原版 $04D6 确认短句）
      'cue-land':      [T(0, .26, 55, 'triangle'), T(.24, .26, 60, 'triangle'), T(.48, .40, 67)],
      // 奉行·产业：清脆上行三连音（交易/增殖）
      'cue-industry':  [T(0, .22, 74), T(.21, .22, 79), T(.42, .38, 83)],
      // 奉行·人口/买米卖米：温暖的四音琶音
      'cue-town':      [T(0, .22, 67, 'triangle'), T(.21, .22, 71, 'triangle'), T(.42, .22, 74, 'triangle'), T(.63, .40, 79)],
      // 搜索/调遣/运输：轻快的两音定位提示
      'cue-move':      [T(0, .24, 76), T(.24, .44, 83)],
      // 同盟/诱纳/离间：号角式三音（外交）
      'cue-envoy':     [T(0, .32, 60, 'triangle'), T(.32, .32, 64, 'triangle'), T(.64, .52, 67, 'triangle')],
      // 记录：存档的两声"叮"
      'cue-record':    [T(0, .20, 84), T(.22, .42, 79)],
      // 征兵/铁铺：三音军令 + 鼓点噪声
      'cue-conscript': [N(0, .10, 400, .24), T(.10, .28, 57), T(.38, .28, 60), T(.66, .42, 64)],
      // 医馆/书馆：读书的三音阶
      'cue-study':     [T(0, .28, 72, 'triangle'), T(.28, .28, 76, 'triangle'), T(.56, .44, 79, 'triangle')],
      // 出阵/AI攻己：激昂上行军号（原版出阵乐句）
      'cue-sortie':    [T(0, .30, 60), T(.30, .30, 64), T(.60, .30, 67), T(.90, .55, 72)],
      // 计略·火：噪声嘶爆 + 下滑
      'cue-st-fire':   [N(0, .42, 2600, .26), S(.04, .44, 1800, 300, 'sawtooth', .18)],
      // 计略·虚报/离间：忽高忽低的两声滑音 + 一个方波尾音（与火计的纯噪声区分）
      'cue-st-ruse':   [S(0, .28, 900, 1400, 'square', .16), S(.30, .30, 1400, 700, 'square', .16), T(.62, .34, 74, 'square', .16)],
      // 计略·诱敌：来回摆动的诱导音
      'cue-st-lure':   [T(0, .26, 69, 'triangle'), T(.27, .26, 64, 'triangle'), T(.54, .26, 69, 'triangle'), T(.81, .40, 72, 'triangle')],
      // 计略·伏兵：低音警示 + 噪声伏击
      'cue-st-trap':   [T(0, .40, 48, 'triangle', .24), N(.40, .16, 1200, .22), T(.58, .46, 55)],
      // 防灾/灾害：下行的小调警报（凶兆）
      'cue-disaster':  [T(0, .36, 72), T(.36, .36, 68), T(.72, .36, 65), T(1.08, .55, 60)],
      // AI 势力互相攻打：紧张的短促军号（区别于出阵）
      'cue-aiwar':     [T(0, .26, 60, 'sawtooth', .17), T(.27, .26, 63, 'sawtooth', .17), T(.54, .26, 67, 'sawtooth', .17), N(.82, .14, 900, .20), T(.96, .48, 72)],
      // 收入：经典的金币叮当上行
      'cue-income':    [T(0, .20, 84), T(.20, .20, 88), T(.40, .46, 91)],
      // 升级/战果：上行大调琶音
      'cue-levelup':   [T(0, .22, 69), T(.22, .22, 73), T(.44, .22, 76), T(.66, .22, 81), T(.88, .48, 85)],
      // 历史事件：庄重的四音和弦式短句（比出阵更低沉舒缓）
      'cue-historical':[T(0, .48, 55, 'triangle'), T(.48, .48, 59, 'triangle'), T(.96, .48, 62, 'triangle'), T(1.44, .70, 67)],
    };
  }
  // 调度一句合成 cue，返回本次创建的音源数组（供 stopCue 停止尚未响完的音符）。
  cueSynth(key) {
    const notes = this.cueNotes()[key];
    if (!notes || !this.ctx) return null;
    const t0 = this.ctx.currentTime + 0.02;
    let end = 0;
    const srcs = [];
    for (const [at, dur, kind, arg, wave, vol] of notes) {
      const when = t0 + at;
      let s;
      if (kind === 't') s = this.tone(arg, dur, wave, vol, when, true);
      else if (kind === 'n') s = this.noise(dur, arg, vol, when, true);
      else if (kind === 's') s = this.sweep(arg[0], arg[1], dur, wave, vol, when, true);
      if (s) srcs.push(s);
      end = Math.max(end, at + dur);
    }
    (this.cueLengths ||= {})[key] = end + 0.02;
    return srcs;
  }
}
