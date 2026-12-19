import assert from "node:assert/strict";
import test from "node:test";
import { createBeeLoop } from "../src/components/home/bee-studio.ts";

test("hero keeps moving across cycles and resumes without counting time off screen", () => {
  let id = 0;
  const pending = new Map();
  const samples = [];
  const loop = createBeeLoop((time) => samples.push(time), {
    requestAnimationFrame(callback) {
      pending.set(++id, callback);
      return id;
    },
    cancelAnimationFrame(key) {
      pending.delete(key);
    },
  });
  const tick = (now) => {
    assert.equal(pending.size, 1, "expected exactly one active animation");
    const [[key, callback]] = pending;
    pending.delete(key);
    callback(now);
  };

  loop.play();
  loop.play();
  for (let ms = 0; ms <= 14500; ms += 50) tick(ms);
  assert.equal(samples.filter((t, i) => t < samples[i - 1]).length, 2);
  assert.ok(Math.abs(samples.at(-1) - 2.5) < 0.001);
  const paused = samples.at(-1);
  loop.pause();
  assert.equal(pending.size, 0);
  loop.play();
  tick(90000);
  assert.equal(samples.at(-1), paused);
  tick(90050);
  assert.ok(Math.abs(samples.at(-1) - paused - 0.05) < 0.001);
});
