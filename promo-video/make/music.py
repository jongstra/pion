"""Compose the film's soundtrack from scratch (needs numpy): python3 music.py music.wav

Every sound is synthesized here, so there is no sample or license to clear.
It shares the muted arpeggio and wide chords of the Pure videos and the
heartbeat and single hit of the PRISMA teaser, in a darker, more secretive
mood: E minor over a low drone that never leaves, half-time drums, and one
inner voice that creeps up and down by semitones (B, C, C sharp, C, B).
The sound follows the sandbox: muffled at first, as if inside the box, slowly wider
as the web is switched on, tight and dry when the keys stay closed. Refusals
are a door falling shut. The big chord lands as the frame locks into the logo.
96 BPM: a bar is 2.5 s, and every shot starts on a bar line.

   0.0  the question: a slow heartbeat        15.0  /mode: muffled again
   2.5  a model of your own: the pulse starts 16.4  the sound slowly widens
   5.0  edits and tests: a low melody         20.0  keys: tight; doors at 21.25, 22.5, 23.75
  11.25 it asks: the drums step back, the     25.0  sandbox: a rise, a gap, the lock at 27.5
        chord and the pulse carry on          30.0  the name: the last chord rings out
"""
import sys
import wave
from functools import lru_cache

import numpy as np

RATE, BPM = 48000, 96
STEP = 15 / BPM  # a sixteenth note
BEAT, BAR = 4 * STEP, 16 * STEP
LENGTH = 34
rng = np.random.default_rng(1048)
target = sys.argv[1]
SIZE = int(RATE * (LENGTH + 3))
DELAY = 3 * STEP
buses = {name: np.zeros((SIZE, 2)) for name in ('drums', 'music', 'room', 'echo')}


def hz(midi):
    return 440 * 2 ** ((midi - 69) / 12)


def clock(seconds):
    return np.arange(int(seconds * RATE)) / RATE


def band(sound, low, high):
    """Filter by FFT with soft edges."""
    f = np.fft.rfftfreq(len(sound), 1 / RATE)
    gain = 1 / np.sqrt(1 + (low / np.maximum(f, 1)) ** 8) / np.sqrt(1 + (f / high) ** 8)
    return np.fft.irfft(np.fft.rfft(sound) * gain, len(sound))


def add(sound, at, gain, pan=0.0, room=0.0, echo=0.0, bus='music'):
    i = int(round(at * RATE))
    if sound.ndim == 1:
        angle = (pan + 1) * np.pi / 4
        sound = sound[:, None] * [np.cos(angle), np.sin(angle)]
    sound = sound[:SIZE - i] * gain
    buses[bus][i:i + len(sound)] += sound
    if room:
        buses['room'][i:i + len(sound)] += sound * room
    if echo:
        buses['echo'][i:i + len(sound)] += sound * echo


@lru_cache(None)
def synth(note, seconds, low, high, decay, attack=.004, release=.05, detune=.006, voices=3, peak=.6, square=False):
    """Detuned saws through a low-pass that closes from `high` to `low` Hz."""
    t, f = clock(seconds + release), hz(note)
    cutoff = low + (high - low) * np.exp(-t / decay)
    out = np.zeros((len(t), 2))
    for v in range(voices):
        spread = 0 if voices == 1 else v / (voices - 1) * 2 - 1
        fv = f * (1 + detune * spread)
        tone = np.zeros(len(t))
        for n in range(1, min(56, int(min(15000, 8 * max(low, high)) / fv)) + 1, 2 if square else 1):
            x = n * fv / cutoff
            shape = 1 / np.sqrt(1 + x ** 6) + peak * np.exp(-(np.log2(x) / .32) ** 2)
            tone += np.sin(2 * np.pi * n * fv * t + v * 2.1 + n * .7 * v) / n * shape
        angle = (spread * .75 + 1) * np.pi / 4
        out += tone[:, None] * [np.cos(angle), np.sin(angle)]
    envelope = np.minimum(1, t / attack) * np.clip((seconds + release - t) / release, 0, 1)
    return out * envelope[:, None] / voices ** .5


@lru_cache(None)
def sub(note, seconds):
    t, f = clock(seconds + .03), hz(note)
    tone = np.sin(2 * np.pi * f * t) + .18 * np.sin(4 * np.pi * f * t)
    return tone * np.minimum(1, t / .006) * np.clip((seconds + .03 - t) / .03, 0, 1)


def make_kick(length=.34, low=46, sweep=3.4, snap=34):
    t = clock(length)
    body = np.sin(2 * np.pi * (low * t + sweep * (1 - np.exp(-t * snap)))) * np.exp(-t * 9)
    click = band(rng.standard_normal(len(t)), 1800, 9000) * np.exp(-t * 320) * .5
    return np.tanh((body + click) * 1.7) * np.clip((length - t) / .04, 0, 1)


kick = make_kick()


def make_shaker():
    """A rounded, breathy stand-in for the hi-hat."""
    t = clock(.13)
    return band(rng.standard_normal(len(t)), 3800, 8200) * np.exp(-t * 34) * np.minimum(1, t / .012)


def make_soft_snare():
    t = clock(.3)
    tone = np.sin(2 * np.pi * (172 * t + .7 * (1 - np.exp(-t * 55)))) * np.exp(-t * 20)
    return np.tanh((tone + band(rng.standard_normal(len(t)), 900, 5600) * np.exp(-t * 17) * .6) * 1.2)


shakers, soft_snare = [make_shaker() for _ in range(4)], make_soft_snare()
kicks = []


def drum(sound, at, gain, pan=0.0, room=0.0):
    if sound is kick:
        kicks.append(at)
    add(sound, at, gain, pan, room, bus='drums')


def riser(start, stop, gain):
    t = clock(stop - start)
    u = t / t[-1]
    noise = rng.standard_normal((len(t), 2))
    out = sum(np.stack([band(noise[:, c], low, low * 2.2) for c in (0, 1)], 1) *
              np.exp(-((u - centre) / .2) ** 2)[:, None]
              for low, centre in ((700, .2), (1500, .5), (3200, .78), (6500, 1)))
    add(out * (u ** 2)[:, None], start, gain, room=.3)



def riser_end():
    """Toms that speed up into the gap before the lock."""
    at, gap = 25 + 2 * BEAT, BEAT / 2
    while at < 27.5 - STEP * 1.2:
        t = clock(.3)
        u = (at - 26.25) / 1.1
        tom = np.sin(2 * np.pi * ((70 + 34 * u) * t + 1.3 * (1 - np.exp(-t * 26)))) * np.exp(-t * 13)
        add(tom, at, .2 + .26 * u, pan=.25 * (-1) ** int(at * 9), room=.12, bus='drums')
        at += gap
        gap = max(STEP / 2, gap * .8)


def impact(at, gain, seconds=2.6):
    t = clock(seconds)
    boom = np.sin(2 * np.pi * (41.2 * t + 2.4 * (1 - np.exp(-t * 9)))) * np.exp(-t * 1.7)
    air = band(rng.standard_normal(len(t)), 1800, 9000) * np.exp(-t * 3.6) * .24
    add((boom + air) * np.clip((seconds - t) / .2, 0, 1), at, gain, room=.4, bus='drums')


def heartbeat(at, gain):
    for shift, size in ((0, 1), (.2, .55)):
        t = clock(.5)
        beat = np.sin(2 * np.pi * (47 * t + 1.1 * (1 - np.exp(-t * 30)))) * np.exp(-t * 9) + .25 * np.sin(2 * np.pi * 94 * t) * np.exp(-t * 14)
        add(beat * np.minimum(1, t / .004), at + shift, gain * size, room=.1, bus='drums')


def key(at, gain):
    """One keystroke: a small click with a wooden body."""
    t = clock(.05)
    tone = 1500 * rng.uniform(.85, 1.15)
    click = band(rng.standard_normal(len(t)), 1700, 6500) * np.exp(-t * 210) + .5 * np.sin(2 * np.pi * tone * .32 * t) * np.exp(-t * 130)
    add(click, at, gain * rng.uniform(.7, 1), pan=rng.uniform(.1, .4), room=.05, bus='drums')


def typing(start, stop, gain=.085):
    """Uneven, like hands on a keyboard, but around the beat."""
    for i in range(int((stop - start) / (STEP / 2))):
        if rng.random() < .82:
            key(start + i * STEP / 2 + rng.uniform(-.012, .012), gain)


def enter(at, gain=.2):
    key(at, gain)
    t = clock(.12)
    add(np.sin(2 * np.pi * 150 * t) * np.exp(-t * 45), at, gain, room=.08, bus='drums')


def door(at, gain):
    """A heavy door falls shut: a dull body, the latch just after it, hardly any ring."""
    t = clock(.7)
    body = np.sin(2 * np.pi * (58 * t + 1.6 * (1 - np.exp(-t * 32)))) * np.exp(-t * 9)
    wood = band(rng.standard_normal(len(t)), 120, 900) * np.exp(-t * 30) * .9
    add(np.tanh((body + wood) * 1.5), at, gain, room=.3, bus='drums')
    t = clock(.16)
    latch = band(rng.standard_normal(len(t)), 1400, 5200) * np.exp(-t * 75) + .3 * sum(np.sin(2 * np.pi * f * t) for f in (1130, 1790, 2510)) / 3 * np.exp(-t * 42)
    add(latch, at + .055, gain * .42, pan=.15, room=.25, bus='drums')


def bell(note, at, gain, pan=0.0, seconds=1.8):
    t, f = clock(seconds), hz(note)
    tone = sum(a * np.sin(2 * np.pi * f * m * t) * np.exp(-t * d) for m, a, d in ((1, 1, 2.6), (2.0, .32, 4.5), (3.01, .16, 8), (5.4, .06, 14)))
    add(tone * np.minimum(1, t / .003) * np.clip((seconds - t) / .1, 0, 1), at, gain, pan=pan, room=.5, echo=.3)


def pad(notes, at, seconds, bright, gain, attack=.05, release=.25):
    for note in notes:
        add(synth(note, seconds, 420 + 900 * bright, 700 + 2600 * bright, .5, attack=attack, release=release, voices=5, detune=.009, peak=.15), at, gain, room=.35)


def low_note(note, at, seconds, gain, fade=0.0, swell=.006):
    tone = sub(note, seconds)
    t = np.arange(len(tone)) / RATE
    add(tone * np.exp(-t * fade) * np.minimum(1, t / swell), at, gain)


def bass(note, at, seconds, gain=1.0, bright=.4):
    add(synth(note + 12, seconds, 150 + 120 * bright, 420 + 900 * bright, .1, voices=3, detune=.008), at, .13 * gain)
    add(sub(note, seconds), at, .27 * gain)


ORDER = [0, 2, 1, 3, 2, 4, 1, 3, 0, 2, 4, 3, 1, 3, 2, 4]


def arp(notes, at, step, bright, gain, dry=False):
    accent = 1 if step in (0, 3, 6, 10, 13) else .55
    add(synth(notes[ORDER[step]] + (12 if step in (6, 13) else 0), .1, 260 + 300 * bright, 620 + 2500 * bright, .07, voices=2, detune=.005),
        at, gain * accent, room=.06 if dry else .24, echo=0 if dry else .24)


def drone(start, stop, gain):
    """Two low strings that beat slowly against each other: the room the film takes place in."""
    t = clock(stop - start)
    out = np.zeros((len(t), 2))
    for f, side in ((41.2, 0), (41.42, 1), (61.7, 1), (61.95, 0), (82.6, 0), (82.2, 1)):
        for n in range(1, 7):
            out[:, side] += np.sin(2 * np.pi * f * n * t + n * side) / n ** 1.9 * (.75 + .25 * np.sin(2 * np.pi * t / (5 + n) + side))
    add(out * (np.minimum(1, t / 1.2) * np.clip((stop - start - t) / .12, 0, 1))[:, None], start, gain, room=.3)


def breath(at, seconds, gain):
    """Dark air that swells up to a moment and stops there."""
    t = clock(seconds)
    u = t / seconds
    air = np.stack([band(rng.standard_normal(len(t)), 260, 1500) for _ in (0, 1)], 1)
    add(air * (u ** 2.4 * np.clip((1 - u) / .03, 0, 1))[:, None], at - seconds, gain, room=.3)


def slide(t, *points):
    """A level that moves in straight lines through (time, level) points."""
    return float(np.interp(t, *zip(*points)))


# The chords: always E minor underneath, with one voice that moves by semitones.
E1 = [52, 55, 59, 64, 66]
E2 = [52, 55, 60, 64, 66]
E3 = [52, 55, 61, 64, 66]
F = [53, 57, 60, 64, 69]
B7 = [51, 57, 60, 63, 66]
#        chord, how open the sound is (0..1)
BARS = {1: (E1, .04), 2: (E2, .16), 3: (E3, .2), 4: (E1, .18), 5: (E1, .18), 6: (E2, .06), 7: (E3, .2), 8: (F, .12), 9: (E1, .16), 10: (B7, .12), 11: (E1, .4)}
BASS = {  # step, note, length in steps
    1: ((0, 28, 7), (8, 28, 7)), 2: ((0, 28, 3), (3, 28, 3), (6, 31, 4), (10, 28, 3), (13, 30, 3)), 3: ((0, 28, 3), (3, 28, 3), (6, 31, 4), (10, 28, 3), (13, 27, 3)),
    4: ((0, 28, 8), (8, 28, 8)), 5: ((0, 28, 4), (4, 28, 6), (10, 31, 3), (13, 30, 3)), 6: ((0, 28, 7), (8, 28, 7)),
    7: ((0, 28, 7), (8, 28, 5), (13, 30, 3)), 8: ((0, 28, 2.6), (3, 29, 2.4), (6, 28, 1.8), (8, 28, 2.4), (11, 29, 2), (14, 28, 1.5)),
    9: ((0, 28, 1.5), (3, 29, 1.5), (6, 28, 1.5), (8, 28, 1.5), (11, 31, 1.5), (14, 30, 1.5)), 10: ((0, 35, 14.5),)}
MELODY = {2: [(0, 67, 6), (6, 66, 10)], 3: [(0, 64, 6), (6, 66, 10)], 7: [(4, 66, 6), (10, 67, 6)]}
KICKS = {1: (0, 10), 2: (0, 7), 3: (0, 7, 10), 4: (0, 7), 5: (4, 10), 6: (0, 10), 7: (0, 10), 8: (0, 3, 11), 9: (0, 3, 11), 10: (0,), 11: (0, 10)}

drone(0, 27.5 - STEP, .05)
drone(27.5, 33.6, .05)

# 0.0 The question: a heartbeat under one closed chord.
for at in (0, 1.25):
    heartbeat(at, .62)
pad(E1[:3], 0, 2.4, 0, .06, attack=.5, release=.4)
for step in range(8, 16):
    arp(E1, step * STEP, step, 0, .02 + .007 * (step - 8))

for bar, (notes, openness) in BARS.items():
    start = bar * BAR
    for step in range(16):
        at = start + step * STEP + (.007 if step % 2 else 0)  # a touch of swing
        tight, rise = bar in (8, 9), bar == 10
        if rise and step >= 15:
            continue  # the gap before the lock
        # While Pion asks, the pulse sinks a little and comes back; it never stops.
        back = slide(at, (10.9, 1), (11.4, .55), (12.8, .55), (13.9, 1))
        # On the web the sound widens slowly over the whole shot, so nothing switches at "Yes".
        wide = slide(at, (15, .04), (16.4, .06), (19, .3), (20, .16)) if bar in (6, 7) else openness
        level = {1: .11, 6: .12, 7: .12, 8: .13, 9: .13, 11: .07}.get(bar, .125)
        arp(notes, at, step, round(wide * back + (.012 * step if rise else 0), 1), level * back, dry=tight)
        if 11.2 < at < 13.1:
            continue  # the drums wait for your answer
        if step in KICKS[bar]:
            drum(kick, at, .58 if step == 0 and bar != 7 else .44)
        if step == 8 and bar in (2, 3, 4, 5, 7, 8, 9):
            drum(soft_snare, at, .26 if tight else .15 if bar in (5, 7) else .3, 0, .1 if tight else .34)  # half-time
        if step % 2 == 0 and bar not in (1, 11) and not (bar == 6 and step < 6):
            drum(shakers[step // 2 % 4], at, (.12 if step % 4 == 2 else .06) * (.6 if rise else .5 if bar == 6 else 1), .2)
        if tight and step % 2:
            drum(shakers[step // 2 % 4], at, .035 + .004 * step * (bar - 7), -.2)
    if bar not in (4, 5, 6, 7, 11):
        pad(notes, start, BAR - .06 - (STEP if rise else 0), openness, {8: .046, 9: .04}.get(bar, .05), attack=.12, release=.06 if rise else .3)
    for step, note, size in BASS.get(bar, ()):
        bass(note, start + step * STEP, size * STEP - .02, .86 if bar == 7 else 1, .12 + openness * (.2 if bar == 7 else .5))
    for step, note, size in MELODY.get(bar, ()):
        add(synth(note, size * STEP, 420 + 600 * openness, 900 + 1200 * openness, .5, attack=.09, release=.35, voices=3, detune=.007, peak=.2), start + step * STEP, .034 if bar == 7 else .05, room=.6, echo=.25)

# 2.5 The menu and the choice.
bell(71, 3.75, .04, .3)
# 5.0 Edit and test: hands on the keys, the edit, two tests that pass.
typing(5.05, 5.85)
enter(5.95)
bell(71, 8.125, .05, .25)
bell(76, 8.125 + STEP, .05, .35)
# 10.0 It asks: one chord under the whole shot, a held breath, then on.
pad(E1, 10, 4.94, .16, .052, attack=.12, release=.3)
typing(10.05, 10.65)
enter(10.8)
breath(11.25, 1.1, .08)
heartbeat(11.25, .42)
heartbeat(12.5, .42)
bell(66, 11.25, .05, -.2)
key(12.5, .1)
enter(13.125, .16)
# 15.0 The web: a command, and the sound slowly widens.
typing(15.05, 15.7)
enter(15.85)
bell(64, 15.875, .04, -.2)
pad(E2, 15, 2.6, .06, .05, attack=.15, release=1)
pad(E3, 17.1, 2.7, .2, .048, attack=1.8, release=.9)  # the next chord grows out of this one
enter(17.5, .14)
typing(17.55, 18, .06)
for i, note in enumerate((71, 76, 79)):
    bell(note, 18.4375 + i * STEP, .032, (-.4, .4, 0)[i])
# 20.0 The keys: three doors.
typing(20.05, 20.8)
for i, at in enumerate((21.25, 22.5, 23.75)):
    door(at, .62 + .06 * i)
# 25.0 The rise, and the lock.
riser(25.3, 27.5 - STEP, .05)
breath(27.5 - STEP, 2, .2)
riser_end()
impact(27.5, .62)
door(27.5, .5)
drum(kick, 27.5, .5)
pad([40, 47, 52, 59, 64, 66], 27.5, 2.42, .45, .075, attack=.008, release=.4)
bass(28, 27.5, 2.4, 1.15, .4)
bell(71, 28.75, .035, .2)
# 30.0 The name: E minor, lower and softer, rings out.
drum(kick, 30, .36)
impact(30, .12, 1.8)
pad([47, 52, 55, 59, 62, 66], 30, 3.2, .26, .075, attack=.08, release=.8)
low_note(28, 30, 3, .26, fade=.6)
low_note(40, 30, 3, .1, fade=.8)
for at, note, gain in ((30, 78, .035), (30 + 2 * BEAT, 74, .032), (31.875, 71, .04), (33.125, 64, .03)):
    bell(note, at, gain, .2)

# Kicks push the music down for a moment, which gives the track its pulse.
t = np.arange(SIZE) / RATE
duck = np.ones(SIZE)
for at in kicks:
    i = int(at * RATE)
    u = t[:int(.24 * RATE)] / .24
    duck[i:i + len(u)] = np.minimum(duck[i:i + len(u)], .32 + .68 * u ** 1.4)
    dip = np.linspace(1, .32, int(.004 * RATE))  # slide down just before the kick, so there is no click
    j = max(0, i - len(dip))
    duck[j:i] = np.minimum(duck[j:i], dip[len(dip) - (i - j):])


def convolve(sound, response):
    size = 2 ** int(np.ceil(np.log2(len(sound) + len(response))))
    return np.fft.irfft(np.fft.rfft(sound, size, 0) * np.fft.rfft(response, size, 0), size, 0)[:SIZE]


r = clock(1.7)
room = rng.standard_normal((len(r), 2)) * np.exp(-r * 4)[:, None]
room = np.stack([band(room[:, c], 260, 7500) for c in (0, 1)], 1)
room /= np.sqrt((room ** 2).sum(0))
echo = np.zeros((int(DELAY * RATE * 7), 2))
for i in range(1, 7):  # repeats alternate left and right
    echo[int(i * DELAY * RATE) - 1, i % 2] = .56 ** i
    echo[int(i * DELAY * RATE) - 1, 1 - i % 2] = .2 * .56 ** i
repeats = convolve(buses['echo'], echo)
repeats = np.stack([band(repeats[:, c], 350, 5200) for c in (0, 1)], 1)
wet = convolve(buses['room'] + repeats * .25, room) * .9
mix = (buses['music'] + repeats + wet) * duck[:, None] + buses['drums']
mix = np.stack([band(mix[:, c], 30, 19000) for c in (0, 1)], 1)[:int(RATE * LENGTH)]
# Trim the deepest bass and lift the top, so the groove survives laptop speakers.
f = np.fft.rfftfreq(len(mix), 1 / RATE)
tilt = 1 - .5 / (1 + (f / 125) ** 4) + .05 / (1 + (3200 / np.maximum(f, 1)) ** 2)
mix = np.fft.irfft(np.fft.rfft(mix, axis=0) * tilt[:, None], len(mix), 0)
t = clock(LENGTH)
mix *= (.72 + .28 * np.clip(t / BAR, 0, 1) ** 2)[:, None]  # the opening is quieter than the rest
mix *= (np.minimum(1, t / .01) * np.clip((LENGTH - t) / 2.4, 0, 1) ** 1.2)[:, None]
mix /= np.percentile(np.abs(mix), 99.7)
mix = np.tanh(mix * .92)
mix *= .89 / np.abs(mix).max()

with wave.open(target, 'wb') as file:
    file.setnchannels(2)
    file.setsampwidth(2)
    file.setframerate(RATE)
    file.writeframes((mix * 32767).astype('<i2').tobytes())
print('Wrote', target)
