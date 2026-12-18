import assert from "node:assert/strict";
import test from "node:test";
import { collabScenes } from "../src/components/collab-scenes.ts";

for (const [mode, scene] of Object.entries(collabScenes.en)) {
  test(`${mode} demo routes messages to devices and agents in the room`, () => {
    const agents = scene.machines.flatMap(({ agents }) => agents.map(({ name }) => name));
    const devices = new Set(scene.machines.map((_, index) => index));
    assert.equal(new Set(agents).size, agents.length);
    for (const step of scene.steps) {
      if (step.entry) devices.add(-1);
      for (const device of [...step.from, ...step.to]) {
        assert.ok(devices.has(device), `${step.title[1]} has no device ${device}`);
      }
      const participants = Object.keys(step.status);
      if (typeof step.speaker === "string") participants.push(step.speaker);
      for (const message of [...step.message, ...(step.alternate ?? [])]) {
        for (const [, name] of message.matchAll(/@([\w-]+)/g)) participants.push(name);
      }
      for (const name of participants) assert.ok(agents.includes(name), `Unknown agent ${name}`);
    }
  });

  test(`${mode} demo offers both replies and resumes the agent that asked`, () => {
    const index = scene.steps.findIndex((step) => step.options);
    assert.ok(index >= 0 && index < scene.steps.length - 1);
    const question = scene.steps[index];
    const reply = scene.steps[index + 1];
    assert.equal(question.status[question.speaker], "ask");
    assert.equal(reply.status[question.speaker], "run");
    for (const language of [0, 1]) {
      assert.notEqual(question.options[0][language], question.options[1][language]);
      assert.notEqual(reply.message[language], reply.alternate[language]);
      for (const message of [reply.message, reply.alternate]) {
        assert.ok(message[language].includes(`@${question.speaker}`));
      }
    }
  });
}
