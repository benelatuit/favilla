---
name: music
description: Writing music with the music tool and listening to audio/MIDI with read: hybrid recorded ensembles, physical-modeling strings/guitars/keys, tube rock guitars, modern poly-synths & 808/drums, programmable FX/reverb/automation, film sync, and .wav/.mp3/.ogg/.flac/.mid inspection. Read before composing, arranging, or inspecting music/audio.
---

# Music

You cannot hear what you write. The `music` tool renders `.music.yaml` scores on a **hybrid workstation** combining recorded CC0 orchestral/chamber instruments with pure-code physical-modeling & modern synth voices, modulated FDN/plate/shimmer spaces, per-track `sound`/`fx`/`automate` controls, and bar-by-bar harmonic/mix diagnostics. Compose musical scores and songs here rather than writing raw sine/noise WAV scripts (for short frame-accurate Foley hits/whooshes in `film`, use `window.filmEvents` / `sfx`).

## 1. Fast workflow

1. **Choose a living sonic world & formal arc**: Discard stock 4-chord loops and default `4/4 D minor` habits. Decide genre, protagonist voice, mode, meter, and dynamic arc first (read `references/idioms.md` for form/harmony idioms; read `references/synth-and-mix.md` when shaping synths, rock guitars, hybrid film beds, drum grids, FX, or automation).
2. **Instant symbolic check (`plan: true`)**: Pass `doc` + `plan: true` to `music` to check `SYNC`, `WRITING`, `TUNE`, and `EAR` in milliseconds; fix rubs, crowding, or stop-time gaps immediately.
3. **Render & listen via metrics**: Call `music` without `plan` to render 24-bit WAV + `.beats.json` + piano roll. Polish at most once if `MIX` flags crowding or glare; stop as soon as balanced.

## 2. Sonic worlds, hybrid layering & groove

- **Hybrid depth (how modern scores sound full)**:
  - **Acoustic & fantasy orchestral** (`chamber`, `orchestral`, `pastoral`, or custom `palette`): recorded `violin`, `cello`, `strings`, `flute`, `oboe`, `clarinet`, `horn`, `choir`, `piano`, `harp`, `celesta`, `marimba` — optionally reinforced underneath with `sub-bass` + lowpass `analog-pad`, `acoustic-guitar` / `koto` arpeggios, `taiko` / `braam` impacts, `sound: { modelBlend: 0.25 }` on solo `violin` for silky high leaps, and `room: shimmer | hall | church`.
  - **Heavy rock / anime OP** (`palette: rock`): `lead-guitar` (`drive: 0.8`, `/Pitch` glides, `1/8d` ping-pong delay), Drop-D palm-muted power chords `[D2+A2+D3]!:.5` on `rhythm-guitar`, `electric-bass` (`ostinato: gallop`), and `kick`/`snare`/`hihat` `pattern:` grids in `room: studio | plate` with `master: { saturation: 0.25 }`.
  - **Electronic / synthwave / Lo-fi** (`palette: electronic | lofi`, optional `groove: true`, `swing: 0.12`): `supersaw`, `synth-pluck`, `synth-brass`, `rhodes`/`epiano`, `nylon-guitar`, `crystal-bell`, `reese-bass` / `sub-bass`, `kick`/`clap`/`hihat`/`riser`, `fx: { sidechain: 0.55, chorus: 0.35 }`, and filter sweeps via `automate: { cutoff: "1: 800 -> 5: 9000" }`.
- **Match percussion to the genre**: Use `kick` / `snare` / `hihat` (`x` closed, `o` open, `g` ghost) / `clap` `pattern:` grids freely in rock, OP, electronic, pop, and Lo-fi cues; in acoustic classical/pastoral cues, avoid dry metronomic hi-hat/shaker ticks and drive pulse with pitched motion (`pizzicato`, `spiccato`, `acoustic-guitar`, `harp`, `marimba`) and skin drums (`timpani`, `taiko`, `frame drum`).
- **Continuous momentum — ban the `N.C.` stop-then-continue tic**: Never cut accompaniment to `N.C.` across section boundaries (`Repeated stop-time pauses`). Bridge phrases with elision, harmonic pivots (`V7`, `bII`, `bVII`, chromatic mediants, `keys:`), `riser` sweeps, or drum fills.
- **Singing register & clear midrange**: Keep solo `violin` in its warm chest (`B3–F#5` for 80%+ of notes; or use `modeled-violin` / `modelBlend` for glare-free high peaks) and keep `D3–G4` uncluttered (`open: true` on `arp`/`pad`).

## 3. Score syntax & worked example

```yaml
cue: paper-grows
length: 52.0
fps: 24
key: D major
meter: 4/4
tempo: 78
palette: chamber
room: salon
loudness: film
cuts: cuts.yaml
sync:
  - { at: 9.10,  bar: 4,  name: first fold,      hit: arrive }
  - { at: 18.30, bar: 7,  name: second fold,     hit: arrive }
  - { at: 33.50, bar: 12, name: the world opens, hit: swell }
  - { at: 49.00, bar: 17, name: title,           hit: button }
parts:
  tune: piano
  answer: glockenspiel
  pulse: { instrument: harp, arp: "0 1 2 3 2 1", unit: 0.5, bars: 1-11 13-16 }
  pad:   { instrument: strings, pad: true }
  bass:  { instrument: pizzicato, beats: "1 3", bars: 4-16 }
chords: |
  Dmaj9 | Gmaj9/D | Dmaj9 | Dmaj9 | Bm9 | Gmaj7 | A7sus4:2 A7:2 | D/F# |
  Gmaj7 | Em9 | Cadd9:2 A7:2 | Gmaj7#11 | A/G | F#m7 | Bm9 | Gm6 | Dmaj9
cells:
  hook: 1.5 .5 1 1
tune: |
  4:  hook(A4 F#4 E4 F#4) | hook(F#4 D4 C#4 D4) | B4:1.5 A4:.5 G4:1 E4:.5 F#4:.5 | B4:3 r:1
  8:  hook(B4 A4 F#4 A4) | hook(D5 B4 A4 B4) | E5:1.5 D5:.5 B4:1 G4:.5 A4:.5 | G4:1 A4:1 B4:.5 C#5:.5 D5:.5 E5:.5
  12: F#5:3 E5:.5 D5:.5 | hook(C#5 B4 A4 B4) | hook(A4 F#4 E4 F#4) | hook(D5 C#5 B4 A4)
  16: G4:2 Bb4:1 A4:1 | F#4:4
answer: |
  2:  r:1 A6:1.5 F#6:.5 E6:1
  7:  r:2 E6:.5 C#6:.5 A6:1
dynamics: "1: p | 4: mp | 8: mp< | 11: mf< | 12: f | 13: mf> | 16: p | 17: mp"
end: { ring: true, fade: 0.8 }
```

- **Notes, inline chords, articulations & glide**: `PITCH:BEATS` (`C4` middle C), dyads/chords `[D2+A2+D3]!:.5` or `[C4,E4,G4]:2`, power chords in `chords:` (`D5 | Bb5 | G5 | A5`), `r:BEATS` rest, `~` tie, `.` staccato, `-` tenuto, `>` stress, `^` marcato, `!` spiccato / guitar palm-mute, `*` pizzicato / pluck, `{E5}F#5:1` grace, `/A5:2` smooth pitch glide from previous note; part-level `articulation: legato | spiccato | pizz | marcato | tremolo | mute | open`.
- **Step-sequencer drums (`pattern:`)**: `parts.kick: { instrument: kick, pattern: "X... ..x. X.x. .... | X... ..x. X.x. ..x.", step: 0.25 }` (`X` accented, `x` hit, `o` open/ringing hat, `g` ghost `-14 dB`, `.` rest; `swing: 0..0.35`). Set top-level `groove: true` when a riff/electronic cue has no `tune` role.
- **Programmable `sound:`, `fx:`, `automate:` & `room:`**:
  - `sound: { cutoff, resonance, brightness, warmth, drive, attack, release, vibrato, unison, detune, pan, width, modelBlend }`
  - `fx: { reverbSend, chorus, sidechain, delay: { time: "1/8d", feedback: 0.28, mix: 0.18, pingPong: true } }`
  - `automate: { cutoff: "1: 600 -> 5: 8400 -> 9: 2200", gainDb: "1: -4 -> 5: 0", send: "1: 0.2 -> 5: 0.6" }`
  - `room: dry | studio | plate | salon | chamber | hall | church | shimmer`; `master: { saturation: 0.2, stereoWidth: 1.08, reverbMix: 1.0 }`.
- **Motifs, sync & audio inspection**: `motifs:` / `copy(1-4, mod, fit, orn)`, `keys:`, `tempos:`, `loop: true` / `loop_from: N`, `sync:` (`arrive | accent | swell | button`); inspect `.wav`/`.mp3`/`.ogg`/`.flac`/`.mid` via `read` (`"cue.wav:4-12"`).

## 4. Reading the report

- **`SYNC` / `WRITING` / `TUNE` & `EAR`**: fix sync >45ms early / >125ms late, semitone rubs, register crowding, out-of-range notes, or `Repeated stop-time pauses`.
- **`MIX`**: ensure `>= 8 dB` `1–4 kHz` clearance for lead melodies (`groove: true` mixes evaluate pulse/crest directly) and zero clicks; once balanced, deliver without chasing fractional LUFS.
