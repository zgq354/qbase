import assert from "node:assert/strict";
import test from "node:test";
import { ChannelCache } from "./channel-cache.js";

test("incomplete Skill keeps the release visible but retries after 15 minutes, independently per channel", async () => {
  let now = 0, requests = 0;
  const cache = new ChannelCache<number>(() => now, n => n === 1);
  const read = (channel: string) => cache.read(channel, async () => ++requests, "normal");
  assert.equal((await read("beta")).report, 1);
  assert.equal((await read("canary")).report, 2);
  now = 899_999;
  assert.equal((await read("beta")).report, 1);
  now++;
  assert.equal((await read("beta")).report, 3);
  assert.equal((await read("canary")).report, 2);
  assert.equal(requests, 3);
});
