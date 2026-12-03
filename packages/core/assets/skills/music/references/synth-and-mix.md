# Physical-Modeling Synths, Drum Grids & Programmable Mix Console

Read this reference when crafting custom timbres, hybrid orchestral+synth beds, heavy rock guitars, electronic grooves, or spatial FX/automation in `.music.yaml`.

## 1. Pure-Code Physical-Modeling & Synth Voices (`favilla-synth-v33`)

All 22 virtual voices synthesize sample-accurately at 48 kHz offline with zero network fetch and mix seamlessly alongside recorded orchestral/chamber instruments (`violin`, `cello`, `strings`, `flute`, `oboe`, `clarinet`, `horn`, `choir`, `piano`, `harp`, `celesta`, `marimba`, `vibraphone`, `timpani`, `frame drum`):

| Family | Instruments & Aliases | Acoustic Character & Idiomatic Range |
| :--- | :--- | :--- |
| **Plucked & Struck Models** | `acoustic-guitar` (`steel-guitar`), `nylon-guitar` (`classical-guitar`), `koto` (`guzheng`), `epiano` (`rhodes`), `crystal-bell` (`glass-bell`) | Karplus-Strong waveguides + 5-mode wood body banks (`E2–E6`); tine+tonebar FM/modal bark + stereo tremolo on `rhodes` (`C2–C7`); shimmering inharmonic partials on `crystal-bell` (`G3–G7`). |
| **Modeled Bowed Soloists** | `modeled-violin` (`synth-violin`), `modeled-cello` (`synth-cello`), plus `sound.modelBlend: 0..1` on recorded `violin`/`cello`/`strings` | Helmholtz stick-slip bow friction + rosin onset through fixed wooden body formants — zero pitch-shift glare on high `G5–C6` cantabile lines. |
| **Heavy Rock & Electric** | `electric-guitar` (`rhythm-guitar`, `clean-guitar`, `crunch-guitar`), `lead-guitar` (`overdrive-guitar`), `electric-bass` (`rock-bass`) | Dual-pickup string waveguide + `2x` oversampled 3-stage 12AX7 tube saturation + British 4×12 cabinet (`Bb1–E6`, Drop-D ready). `!` triggers tight palm-mute chugs; `/Pitch` glides smoothly on solos. |
| **Modern Poly-Synths & Bass** | `supersaw` (`synth-lead`), `analog-pad` (`warm-pad`, `synth-pad`), `synth-pluck` (`pluck`), `synth-brass`, `sub-bass` (`808`), `reese-bass` (`synth-bass`) | 7-voice stereo PolyBLEP unison (`supersaw`), lush PWM+chorus (`analog-pad`), snappy ZDF filter pluck, phase-locked sub-harmonic `808`, and mono-below-145Hz swirling `reese-bass`. |
| **Drum Kit & Trailer FX** | `kick`, `snare`, `hihat` (`hat`, `open-hat`), `clap`, `taiko` (`war-drum`), `braam` (`impact`), `riser` (`sweep`) | Punchy pitch-swept membrane `kick`, dual-mode `snare`, 6-oscillator metallic `hihat` (`x` closed / `o` open), Haas stereo `clap`, deep `taiko`, trailer `braam`, and bar-duration-matched `riser` sweep. |

## 2. Per-Part `sound:`, `fx:`, `automate:` & Spaces

Attach `sound`, `fx`, and `automate` to any part (recorded or synthesized):

```yaml
room: shimmer # dry | studio | plate | salon | chamber | hall | church | shimmer
master: { saturation: 0.18, stereoWidth: 1.08, reverbMix: 1.0 }
parts:
  lead:
    instrument: supersaw
    line: true
    sound:
      unison: 1.0        # 0..1 (1..7 detuned stereo voices on supersaw)
      detune: 0.62       # 0..1 stereo spread detune
      cutoff: 2400       # 80..18000 Hz lowpass
      resonance: 0.22    # 0..1 filter Q
      brightness: 0.2    # -1..1 2.4kHz shelf
      warmth: 0.15       # -1..1 220Hz body
      drive: 0.3         # 0..1 oversampled harmonic saturation
      attack: 0.01       # sec
      release: 0.25      # sec
      vibrato: 0.45      # 0..1 delayed 5.6Hz pitch vibrato
      pan: 0.0           # -1..1 stereo seat override
      width: 1.15        # 0..1.5 Mid/Side width
    fx:
      reverbSend: 0.42   # 0..1 wet send into room FDN
      chorus: 0.25       # 0..1 stereo modulated ensemble
      sidechain: 0.55    # 0..1 smooth ducking on kick / taiko / braam hits
      delay: { time: "1/8d", feedback: 0.3, mix: 0.2, pingPong: true } # 1/16 | 1/8 | 1/8d | 1/4 | sec
    automate:
      cutoff: "1: 750 -> 5: 9200 -> 8: 3400" # bar: value breakpoints (supports gainDb, send, drive, pan)
```

## 3. Expressive Notation Recipes (Adapt Freely — Never Stamp Verbatim)

### A. Celtic / Fantasy Hybrid (*Cage of Almeria* / Modern JRPG Concert Feel)
- **Secret**: Layer a dark `sub-bass` (beats `1 4` in `6/8`) + warm lowpass `analog-pad` (`cutoff: 1800 -> 3600`) **underneath** acoustic `violin` (`sound: { modelBlend: 0.25 }`), `flute` countermelody, `acoustic-guitar` (`arp: updown, open: true`), and `taiko` pulse inside `room: shimmer`.
- Use `/Pitch` expressive fingerboard slides (`B4:1.5 E5:1.5 /G5:1.5 F#5:1.5`) and `^` marcato peaks.

### B. Heavy Rock / Anime OP (*Strive* / J-Rock Drive)
- **Secret**: Pair singing `lead-guitar` (`drive: 0.84`, `delay: { time: "1/8d", mix: 0.18, pingPong: true }`) over Drop-D power-chord `chords: "D5 | Bb5 | G5 | A5"` and tight palm-muted dyads/triads (`[D2+A2+D3]!:.5 [D2+A2]!:.5 [D2+A2+D3]^:1`) on `rhythm-guitar` (`level: -4, width: 1.2`).
- Lock `electric-bass` (`ostinato: gallop, unit: 0.5`) to `kick` (`pattern: "X... ..x. X.x. ...."`), `snare` (`".... X..g .... X..."`), and `hihat` (`"x.x. x.o. x.x. x.o."`) in `room: studio` with `master: { saturation: 0.28 }`.

### C. Electronic / Lo-fi Groove (`groove: true`)
- Set `groove: true` when riff/synth/keys textures lead without a classical `tune:` role, add `swing: 0.10..0.18` for human pocket, use `fx.sidechain: 0.5..0.75` on pads/bass against `kick`, and sweep `automate.cutoff` into drops alongside a 1-bar `riser`.
