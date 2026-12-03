import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { anyHandsOn, handsOn, holdHands, whenAllRest, whenRest } from '../src/lib/hands';

// A box as the watch sees it: a touch begins on the box and ends on the node it began on, with the fingers still on
// the screen counted. Without a window there is no `scrollend`, so a coast is over once it has been still for 150 ms.
const box = () => new EventTarget() as unknown as HTMLElement;
const send = (on: EventTarget, type: string, id: number, target: EventTarget, onScreen: number) =>
  on.dispatchEvent(Object.assign(new Event(type), { changedTouches: [{ identifier: id, target }], touches: Array.from({ length: onScreen }) }));
const press = (el: HTMLElement, { id = 1, on = el as EventTarget, onScreen = 1 } = {}) => send(el, 'touchstart', id, on, onScreen);
const lift = (on: EventTarget, { id = 1, onScreen = 0, cancel = false } = {}) => send(on, cancel ? 'touchcancel' : 'touchend', id, on, onScreen);
const scroll = (el: HTMLElement) => el.dispatchEvent(new Event('scroll'));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('rests the moment a tap lifts, and a drag only once its coast has been still for a while', () => {
  const el = box();
  const rest = vi.fn();
  holdHands(el, rest);
  press(el);
  expect(handsOn(el)).toBe(true);
  lift(el);
  expect(handsOn(el)).toBe(false);
  expect(rest).toHaveBeenCalledTimes(1);

  press(el);
  scroll(el);
  lift(el);
  expect(handsOn(el)).toBe(true);
  vi.advanceTimersByTime(100);
  scroll(el);
  vi.advanceTimersByTime(149);
  expect(handsOn(el)).toBe(true);
  expect(rest).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(handsOn(el)).toBe(false);
  expect(rest).toHaveBeenCalledTimes(2);
});

it('stays down while a finger is left, and a coast caught by a finger rests once, when that finger lifts', () => {
  const el = box();
  const rest = vi.fn();
  holdHands(el, rest);
  press(el);
  press(el, { id: 2, onScreen: 2 });
  scroll(el);
  lift(el, { id: 2, onScreen: 1 });
  vi.advanceTimersByTime(500);
  expect(handsOn(el)).toBe(true);
  lift(el);
  expect(handsOn(el)).toBe(true);
  // Caught as it coasts: down again, and not at rest in between.
  press(el);
  vi.advanceTimersByTime(500);
  expect(handsOn(el)).toBe(true);
  expect(rest).not.toHaveBeenCalled();
  lift(el);
  expect(handsOn(el)).toBe(false);
  expect(rest).toHaveBeenCalledTimes(1);
});

it('hears a touch end on the node it began on, though that node has left the page since', () => {
  const el = box();
  holdHands(el);
  // The streamed paragraph under the finger, drawn again: its end reaches the old node and goes no further.
  const paragraph = new EventTarget();
  press(el, { on: paragraph });
  scroll(el);
  lift(paragraph);
  expect(handsOn(el)).toBe(true);
  vi.advanceTimersByTime(150);
  expect(handsOn(el)).toBe(false);
});

it('forgets a touch whose end was never heard once every finger on the screen is a new one', () => {
  const el = box();
  holdHands(el);
  press(el);
  press(el, { id: 7 });
  lift(el, { id: 7 });
  expect(handsOn(el)).toBe(false);
});

it('takes a cancelled touch as a drag the browser took over, at rest once the box is still', () => {
  const el = box();
  holdHands(el);
  press(el);
  lift(el, { cancel: true });
  expect(handsOn(el)).toBe(true);
  vi.advanceTimersByTime(150);
  expect(handsOn(el)).toBe(false);
});

it('runs what waits for rest once, at once when nothing is on the box', () => {
  const el = box();
  const release = holdHands(el);
  const now = vi.fn();
  whenRest(el, now);
  expect(now).toHaveBeenCalledTimes(1);
  const later = vi.fn();
  press(el);
  whenRest(el, later);
  expect(later).not.toHaveBeenCalled();
  lift(el);
  expect(later).toHaveBeenCalledTimes(1);
  press(el);
  lift(el);
  expect(later).toHaveBeenCalledTimes(1);
  release();
});

it('watches a box for as long as anything holds it, and stops when the last lets go', async () => {
  const el = box();
  const first = vi.fn();
  const releaseFirst = holdHands(el, first);
  const releaseSecond = holdHands(el);
  releaseFirst();
  releaseFirst();
  press(el);
  expect(handsOn(el)).toBe(true);
  lift(el);
  expect(first).not.toHaveBeenCalled();
  releaseSecond();
  await Promise.resolve();
  press(el);
  expect(handsOn(el)).toBe(false);
  expect(handsOn(null)).toBe(false);
});

it('keeps a finger that is down when its one holder lets go and takes hold again at once, as an effect set up again does', async () => {
  const el = box();
  const release = holdHands(el);
  press(el);
  release();
  const rest = vi.fn();
  holdHands(el, rest);
  await Promise.resolve();
  expect(handsOn(el)).toBe(true);
  lift(el);
  expect(rest).toHaveBeenCalledTimes(1);
});

it('tells the page as a whole whether any held box is under a finger or coasting, and when all rest', () => {
  const a = box();
  const b = box();
  const releaseA = holdHands(a);
  const releaseB = holdHands(b);
  const rested = vi.fn();
  whenAllRest(rested);
  expect(rested).toHaveBeenCalledTimes(1);
  press(a);
  press(b, { id: 2 });
  expect(anyHandsOn()).toBe(true);
  whenAllRest(rested);
  lift(a);
  expect(anyHandsOn()).toBe(true);
  expect(rested).toHaveBeenCalledTimes(1);
  // The second box thrown: it coasts, and the page is told once the coast is still.
  scroll(b);
  lift(b, { id: 2 });
  expect(anyHandsOn()).toBe(true);
  vi.advanceTimersByTime(150);
  expect(anyHandsOn()).toBe(false);
  expect(rested).toHaveBeenCalledTimes(2);
  // A box let go under a finger no longer holds the page.
  press(a);
  whenAllRest(rested);
  releaseA();
  releaseB();
  return Promise.resolve().then(() => {
    expect(anyHandsOn()).toBe(false);
    expect(rested).toHaveBeenCalledTimes(3);
  });
});
