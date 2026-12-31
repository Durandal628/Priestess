import { LOUDNESS_STEP_MS } from "./speech/audio.ts";

/** What the body is asked to look like, in Live2D's usual ranges: angles in degrees (-30..30), the rest 0..1. */
export interface Pose {
  readonly angleX: number;
  readonly angleY: number;
  readonly angleZ: number;
  readonly eyesOpen: number;
  readonly mouthOpen: number;
  readonly smile: number;
}

type Head = readonly [x: number, y: number, z: number];

/** A posture she keeps until the next one. `roam` scales how far her head wanders while she keeps it. */
interface Mood {
  readonly head: Head;
  readonly eyes: number;
  readonly smile: number;
  readonly roam: number;
}

/** A short movement on top of the posture. `at` runs from 0 to 1 and starts and ends at zero. */
interface Gesture {
  readonly ms: number;
  readonly at: (u: number) => Head;
}

const MOODS: Readonly<Record<string, Mood>> = {
  neutral: { head: [0, 0, 0], eyes: 1, smile: 0.5, roam: 1 },
  soft_smile: { head: [4, 2, 12], eyes: 0.95, smile: 1, roam: 0.8 },
  thoughtful: { head: [-14, 8, -14], eyes: 0.85, smile: 0.4, roam: 0.5 },
  look_away: { head: [26, -2, 6], eyes: 0.95, smile: 0.4, roam: 0.35 },
  look_down: { head: [-6, -20, -10], eyes: 0.7, smile: 0.3, roam: 0.4 },
  serious: { head: [0, -3, 0], eyes: 1, smile: 0.1, roam: 0.3 },
};

const window = (u: number) => Math.sin(Math.PI * u) ** 2;
const GESTURES: Readonly<Record<string, Gesture>> = {
  nod: { ms: 1100, at: (u) => [0, -16 * window(u) * Math.sin(4 * Math.PI * u), 3 * window(u)] },
  shake_head: { ms: 1400, at: (u) => [18 * window(u) * Math.sin(6 * Math.PI * u), 0, 0] },
  tilt_head: { ms: 1800, at: (u) => [0, 0, 18 * window(u)] },
};

export const ACTS: ReadonlySet<string> = new Set([...Object.keys(MOODS), ...Object.keys(GESTURES)]);

/** Critically damped spring. Position and speed never jump, whatever the target does and whenever it changes. */
class Spring {
  value: number;
  #speed = 0;
  readonly #stiffness: number;

  constructor(value: number, stiffness: number) {
    this.value = value;
    this.#stiffness = stiffness;
  }

  step(target: number, dt: number): number {
    const w = this.#stiffness;
    const offset = this.value - target;
    const push = (this.#speed + w * offset) * dt;
    const decay = Math.exp(-w * dt);
    this.#speed = (this.#speed - w * push) * decay;
    this.value = target + (offset + push) * decay;
    return this.value;
  }
}

const HEAD_STIFFNESS = 4.5;
const FACE_STIFFNESS = 8;
const GESTURE_STIFFNESS = 16;
const MOUTH_STIFFNESS = 17;
const BLINK_MS = 260;
const SYLLABLE_MS = 200;
/** The mouth spring trails its target by about this much, so it reads the loudness this far ahead. */
const MOUTH_LEAD_MS = 90;
const MAX_STEP_S = 1 / 60;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * One continuous body. Nothing here is a clip: a posture, a slow wander, gestures, blinks and the mouth are added
 * together every frame, and each passes through a spring, so any command can arrive at any moment.
 */
export class Motion {
  readonly #random: () => number;
  readonly #head: readonly Spring[] = [0, 0, 0].map((v) => new Spring(v, HEAD_STIFFNESS));
  readonly #accent: readonly Spring[] = [0, 0, 0].map((v) => new Spring(v, GESTURE_STIFFNESS));
  readonly #eyes = new Spring(1, FACE_STIFFNESS);
  readonly #smile = new Spring(0.5, FACE_STIFFNESS);
  readonly #mouth = new Spring(0, MOUTH_STIFFNESS);
  #now = 0;
  #mood: Mood = MOODS["neutral"]!;
  #glance: Head = [0, 0, 0];
  #glanceUntil = 0;
  #gesture: { readonly shape: Gesture; readonly from: number } | null = null;
  #blinkAt: number;
  #speakingFrom = 0;
  #speakingUntil = 0;
  #loudness: readonly number[] | null = null;
  #syllableUntil = 0;
  #syllable = 0;

  constructor(random: () => number = Math.random) {
    this.#random = random;
    this.#blinkAt = this.#between(1000, 3000);
  }

  /** Returns false when she has no such act. */
  act(name: string): boolean {
    const mood = MOODS[name];
    const shape = GESTURES[name];
    if (mood) this.#mood = mood;
    else if (shape) this.#gesture = { shape, from: this.#now };
    else return false;
    return true;
  }

  /** Without `loudness` the mouth makes up its syllables. */
  speak(durationMs: number, loudness?: readonly number[]): void {
    this.#loudness = loudness ?? null;
    this.#speakingFrom = this.#now;
    this.#speakingUntil = this.#now + durationMs;
  }

  /** Interrupted: stop talking and settle. The springs carry her there, so this does not jump either. */
  reset(): void {
    this.#mood = MOODS["neutral"]!;
    this.#gesture = null;
    this.#speakingUntil = this.#now;
  }

  advance(ms: number): Pose {
    let left = clamp(ms, 0, 1000) / 1000;
    let pose = this.#step(Math.min(left, MAX_STEP_S));
    for (left -= MAX_STEP_S; left > 1e-9; left -= MAX_STEP_S) pose = this.#step(Math.min(left, MAX_STEP_S));
    return pose;
  }

  #between(low: number, high: number): number {
    return low + this.#random() * (high - low);
  }

  #step(dt: number): Pose {
    this.#now += dt * 1000;
    const now = this.#now;
    const speaking = now < this.#speakingUntil;
    const wander = this.#wander(now, speaking);
    const accent = this.#gestureAt(now);
    const head = this.#head.map((spring, i) => {
      const target = this.#mood.head[i]! + wander[i]! * this.#mood.roam;
      return clamp(spring.step(target, dt) + this.#accent[i]!.step(accent[i]!, dt), -30, 30);
    });
    return {
      angleX: head[0]!,
      angleY: head[1]!,
      angleZ: head[2]!,
      eyesOpen: clamp(this.#eyes.step(this.#mood.eyes, dt) * this.#blink(now), 0, 1),
      mouthOpen: clamp(this.#mouth.step(this.#mouthTarget(now, speaking), dt), 0, 1),
      smile: clamp(this.#smile.step(this.#mood.smile, dt), 0, 1),
    };
  }

  /** Looks somewhere, stays a while, looks elsewhere; the slow waves keep a held pose from freezing. */
  #wander(now: number, speaking: boolean): Head {
    if (now >= this.#glanceUntil) {
      const x = this.#between(-17, 17);
      this.#glance = [x, this.#between(-6, 6), x * 0.3 + this.#between(-10, 10)];
      this.#glanceUntil = now + (speaking ? this.#between(700, 1900) : this.#between(1600, 4800));
    }
    const t = now / 1000;
    return [
      this.#glance[0] + 2.2 * Math.sin(0.83 * t) + 1.3 * Math.sin(1.37 * t + 1),
      this.#glance[1] + 1.5 * Math.sin(1.11 * t + 2),
      this.#glance[2] + 2.4 * Math.sin(0.61 * t + 3) + 1.2 * Math.sin(1.73 * t),
    ];
  }

  #gestureAt(now: number): Head {
    if (!this.#gesture) return [0, 0, 0];
    const u = (now - this.#gesture.from) / this.#gesture.shape.ms;
    if (u < 1) return this.#gesture.shape.at(u);
    this.#gesture = null;
    return [0, 0, 0];
  }

  #blink(now: number): number {
    const u = (now - this.#blinkAt) / BLINK_MS;
    if (u < 0) return 1;
    if (u < 1) return 1 - window(u);
    this.#blinkAt = now + (this.#random() < 0.15 ? 120 : this.#between(1800, 5500));
    return 1;
  }

  #mouthTarget(now: number, speaking: boolean): number {
    if (!speaking) return 0;
    if (this.#loudness) {
      return this.#loudness[Math.floor((now - this.#speakingFrom + MOUTH_LEAD_MS) / LOUDNESS_STEP_MS)] ?? 0;
    }
    if (now >= this.#syllableUntil) {
      this.#syllable = this.#syllable > 0.45 ? this.#between(0.12, 0.35) : this.#between(0.55, 0.95);
      this.#syllableUntil = now + SYLLABLE_MS * this.#between(0.7, 1.3);
    }
    return this.#syllable;
  }
}
