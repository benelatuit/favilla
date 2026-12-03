/**
 * How each kind of step moves while it runs, in one place for whoever needs the timing or the pictures. The pictures
 * are drawn cell by cell in pixel-tools.ts (one 17 × 17 stage, three tones of the brand's prism), and their time is
 * kept by tool-lifecycle.ts (the beat, the way home, the status marks, the state machine of one icon).
 *
 * - Every motion loops on the pen's beat of 1.8 s (components/Pen.tsx) and starts and ends on the still icon, so the
 *   motion grows out of the icon and goes back into it, and a step that does not move is the still icon itself.
 * - A step that stops goes home along its own loop, paced by how many cells still have to change.
 * - Each tool has one action, which is what it does, drawn from the shape of its own icon.
 */
import { TIMING } from './tool-lifecycle';

export { BEAT_MS, TIMING, createMachine, travelPlan, type Machine, type Phase, type Outcome, type SettlePlan } from './tool-lifecycle';
export {
  ART,
  PAD,
  PIXEL_KINDS,
  STAGE,
  pixelMotion,
  restPaths,
  stateFrame,
  statePaths,
  type Grid,
  type MotionKind,
  type PixelMotion,
  type PixelState,
} from './pixel-tools';

/** The longest way home a stopped step takes to its still icon. */
export const SETTLE_MS = TIMING.travel.max;
/** How long a failed step's mark takes to come in. */
export const JOLT_MS = TIMING.fail.duration;
