import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeEvent, decodeReply } from "@qbase/core/daemon-protocol";
import { requestHttp, startDaemonServer } from "./daemon.js";
import { resolveRuntimePaths } from "./runtime-registry.js";
import { Loopback } from "./loopback-http.js";

const home = await mkdtemp(join(tmpdir(),"qbase-http-"));
process.env.QBASE_DATA_HOME = home;
test.after(()=>rm(home,{recursive:true,force:true}));

test("v1 rejects unknown versions and codes",()=>{
  assert.throws(()=>decodeEvent('{"v":2,"type":"vaults.changed","ts":1,"payload":{}}'));
  assert.throws(()=>decodeReply('{"ok":false,"code":"constructor","error":"x"}'));
});

test("concurrent discovery publishes only origin",async t=>{
  const daemon = await startDaemonServer();
  t.after(()=>daemon.close());
  assert.equal(daemon.info.http_origin,undefined);
  const origins = await Promise.all(Array.from({length:10},()=>requestHttp("http.ensure")));
  assert.deepEqual([...new Set(origins.map(o=>o.origin))],[daemon.info.http_origin]);
  const {origin,ticket} = await requestHttp("http.issue_ticket");
  const {session_token} = await requestHttp("http.issue_session");
  const meta = await readFile((await resolveRuntimePaths()).daemonJsonPath,"utf8");
  assert.equal(JSON.parse(meta).http_origin,origin);
  for (const key of [ticket,session_token]) assert.ok(key && !meta.includes(key));
  const health = decodeReply(await (await fetch(origin+"/v1/health")).text());
  assert.ok(health.ok);
  assert.deepEqual(health.data,{instance_id:daemon.info.instance_id});
});

test("publication failure closes listener and allows retry",async t=>{
  let failed = "";
  const http = new Loopback({health:()=>({}),execute:async()=>{throw Error()},outcome:()=>null},origin=>{
    if (!failed) {failed=origin;throw Error("publication");}
  });
  t.after(()=>{http.drain();return http.finish()});
  await assert.rejects(http.issue("http.ensure","read"),/publication/);
  assert.equal(http.state,"off");
  await assert.rejects(fetch(failed));
  await http.issue("http.ensure","read");
  assert.equal(http.state,"listening");
});
