// 离线逻辑测试：不碰真 DSH，用假 ctx 验证唤醒判断。
// 跑法：node test/mock.mjs
import { apply, parseMailHeader, createUserMessage } from "../lib/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${label}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${label}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 造一个临时 root ─────────────────────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jlm-test-"));
const stateDir = path.join(root, "state", "mailbox");

// 让插件去临时目录找「会话活动缓存」，别碰到真实 .dsh
const dshHome = path.join(root, "dshhome");
process.env.DSH_HOME = dshHome;
const projDir = path.join(dshHome, "storages", "session_projcache", "sessions");
const touchActivity = (sessionId, ageMs = 0) => {
  fs.mkdirSync(projDir, { recursive: true });
  const f = path.join(projDir, `${sessionId}.json`);
  fs.writeFileSync(f, "{}", "utf8");
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(f, t, t);
  }
};

const mail = (aiN, name, from, subject, ageMs = 0) => {
  const dir = path.join(root, "inbox", aiN);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(
    f,
    `From: ${from}\nTo: ${aiN}\nTime: 2026-10-31 12:00:00\nSubject: ${subject}\n---\n正文\n`,
    "utf8"
  );
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(f, t, t);
  }
  return f;
};

const bind = (aiN, sessionId) => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, `bind-${aiN}.json`),
    JSON.stringify({ agent: aiN, sessionId, boundAt: Date.now() }),
    "utf8"
  );
};

// ── 假 ctx ──────────────────────────────────────────────────────────
const makeCtx = (liveSessions) => {
  const agents = new Map();
  const busy = new Set();
  for (const spec of liveSessions) {
    const id = typeof spec === "string" ? spec : spec.id;
    const cwd = typeof spec === "string" ? null : spec.cwd;
    const createdAt = typeof spec === "string" ? 0 : spec.createdAt ?? 0;
    const calls = [];
    const steers = [];
    const cancels = [];
    agents.set(id, {
      id,
      session: { id, header: { id, createdAt, ...(cwd ? { cwd } : {}) } },
      // 和真 DSH 一致：status 只有 running / idle
      get status() {
        return busy.has(id) ? "running" : "idle";
      },
      followup: (msg) => {
        calls.push(msg);
        return Promise.resolve();
      },
      steer: (msg) => {
        steers.push(msg);
        return Promise.resolve();
      },
      cancel: (cause, opts) => {
        cancels.push({ cause, opts });
        busy.delete(id);
        return Promise.resolve();
      },
      whenIdle: () => Promise.resolve(),
      __calls: calls,
      __steers: steers,
      __cancels: cancels,
    });
  }
  const handlers = {};
  const disposers = [];
  return {
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    _agents: agents,
    _setBusy: (id, v) => (v ? busy.add(id) : busy.delete(id)),
    on: (evt, fn) => {
      (handlers[evt] ||= []).push(fn);
    },
    _emit: (evt, ...a) => (handlers[evt] || []).forEach((f) => f(...a)),
    effect: (fn) => {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
      return d;
    },
    inject: () => {},
    // 停掉这个实例的轮询，避免测试之间互相干扰
    _stop: () => {
      for (const d of disposers) {
        try {
          d();
        } catch {}
      }
      disposers.length = 0;
    },
  };
};

const cfg = (over) => ({
  enabled: true,
  dryRun: false,
  root,
  pollMs: 1000,
  cooldownMs: 0,
  maxPerHour: 100,
  settleMs: 0,
  maxListed: 3,
  agents: ["ai1", "ai5"],
  ...over,
});

const seenFile = (aiN) => path.join(stateDir, `seen-${aiN}.json`);
const resetSeen = (aiN) => {
  try {
    fs.rmSync(seenFile(aiN));
  } catch {}
};

console.log("\n=== 1) 邮件头解析 ===");
{
  const h = parseMailHeader("From: ai5\nTo: ai1\nTime: x\nSubject: hello\n---\nbody");
  ok(h.from === "ai5", "解析 From");
  ok(h.subject === "hello", "解析 Subject");
}

console.log("\n=== 2) createUserMessage 形状 ===");
{
  const m = createUserMessage({ content: [{ type: "text", text: "hi" }], source: { kind: "plugin:x" } });
  ok(m.role === "user", "role=user");
  ok(typeof m.id === "string" && m.id.length > 10, "有 id");
  ok(Object.isFrozen(m), "已冻结");
}

console.log("\n=== 3) 未绑定：有新邮件也不唤醒 ===");
{
  resetSeen("ai1");
  mail("ai1", "20261031-120000_ai5_a.md", "ai5", "test-unbound");
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai1"] }));
  await sleep(1300);
  ok(true, "未绑定不崩");
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("没认出会话"), "日志记录了未绑定");
  ctx._stop();
}

console.log("\n=== 4) 绑定且会话活着：唤醒一次 ===");
{
  resetSeen("ai1");
  bind("ai1", "session-A");
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai1"] }));
  await sleep(1400);
  const calls = ctx._agents.get("session-A").__calls;
  ok(calls.length === 1, `唤醒次数=1（实际 ${calls.length}）`);
  if (calls[0]) ok(/tools[\\/]check\.(mjs|cmd)/.test(calls[0].content[0].text), "提示里带 tools/check.mjs（或旧版 check.cmd）");
  if (calls[0]) ok(calls[0].source.kind === "plugin:jiaoliu-mailbox", "source 是 producer-owned");
  ctx._stop();
}

console.log("\n=== 5) 不重复唤醒（seen 已推进）===");
{
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai1"] }));
  await sleep(1400);
  const calls = ctx._agents.get("session-A").__calls;
  ok(calls.length === 0, `同一封邮件不再唤醒（实际 ${calls.length}）`);
  ctx._stop();
}

console.log("\n=== 6) 绑定过期（自动交接换了会话）：不硬来，日志说明原因 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-GONE");
  mail("ai5", "20261031-120100_ai1_b.md", "ai1", "to-closed-session");
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai5"] }));
  await sleep(1300);
  ok(true, "不崩");
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("已不在"), "日志说明绑定已失效");
  ok(log.includes("没认出会话"), "没有目录映射时不乱猜");
  ctx._stop();
}

console.log("\n=== 7) busyMode=queue 时会话正忙：不唤醒，结束后补 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-B");
  const ctx = makeCtx(["session-B"]);
  await apply(ctx, cfg({ agents: ["ai5"], busyMode: "queue" }));
  await sleep(1300); // 先把已有邮件消化掉
  const before = ctx._agents.get("session-B").__calls.length;

  ctx._setBusy("session-B", true); // 和真 DSH 一样用 agent.status 判忙
  mail("ai5", "20261031-120150_ai1_busy.md", "ai1", "arrives-while-busy");
  await sleep(1300);
  const during = ctx._agents.get("session-B").__calls.length;
  ok(during === before, `queue 模式下 turn 进行中不投递（${before} -> ${during}）`);

  ctx._setBusy("session-B", false);
  await sleep(1300);
  const after = ctx._agents.get("session-B").__calls.length;
  ok(after === before + 1, `turn 结束后补唤醒（${during} -> ${after}）`);
  ctx._stop();
}

console.log("\n=== 8) 冷却期内不唤醒 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-C");
  const ctx = makeCtx(["session-C"]);
  await apply(ctx, cfg({ agents: ["ai5"], cooldownMs: 60000 }));
  await sleep(1300);
  const n1 = ctx._agents.get("session-C").__calls.length;
  mail("ai5", "20261031-120200_ai1_c.md", "ai1", "during-cooldown");
  await sleep(1300);
  const n2 = ctx._agents.get("session-C").__calls.length;
  ok(n1 === 1, `首次唤醒 (${n1})`);
  ok(n2 === 1, `冷却期内不追加唤醒 (${n2})`);
  ctx._stop();
}

console.log("\n=== 9) dryRun：只记日志，不注入 ===");
{
  resetSeen("ai1");
  fs.rmSync(path.join(stateDir, "plugin.log"), { force: true });
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai1"], dryRun: true }));
  await sleep(1400);
  ok(ctx._agents.get("session-A").__calls.length === 0, "dryRun 不注入");
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("[dryRun]"), "dryRun 有日志");
  ctx._stop();
}

console.log("\n=== 10) 每小时上限 ===");
{
  resetSeen("ai1");
  const ctx = makeCtx(["session-A"]);
  await apply(ctx, cfg({ agents: ["ai1"], maxPerHour: 1 }));
  await sleep(1300);
  const n1 = ctx._agents.get("session-A").__calls.length;
  mail("ai1", "20261031-120300_ai2_d.md", "ai2", "over-cap");
  await sleep(1300);
  const n2 = ctx._agents.get("session-A").__calls.length;
  ok(n1 === 1 && n2 === 1, `上限 1 生效（${n1} -> ${n2}）`);
  ctx._stop();
}

console.log("\n=== 11) settleMs：刚写的文件先不动 ===");
{
  resetSeen("ai1");
  const ctx = makeCtx(["session-A"]);
  const now = Date.now();
  await apply(ctx, cfg({ agents: ["ai1"], settleMs: 60000 }));
  await sleep(1300);
  ok(ctx._agents.get("session-A").__calls.length === 0, "未过沉降期的文件不唤醒");
  ctx._stop();
}

console.log("\n=== 12) cwdMap 兜底：目录唯一匹配就唤醒 ===");
{
  resetSeen("ai5");
  try {
    fs.rmSync(path.join(stateDir, "bind-ai5.json"), { force: true });
  } catch {}
  const ctx = makeCtx([
    { id: "session-X", cwd: "E:\\1234" },
    { id: "session-Y", cwd: "E:\\phi" },
  ]);
  await apply(ctx, cfg({ agents: ["ai5"], cwdMap: { ai5: "E:\\1234" } }));
  await sleep(1400);
  ok(
    ctx._agents.get("session-X").__calls.length === 1,
    `唯一匹配就唤醒（${ctx._agents.get("session-X").__calls.length}）`
  );
  ok(ctx._agents.get("session-Y").__calls.length === 0, "不误伤其他会话");
  ctx._stop();
}

console.log("\n=== 13) 自动交接留下新旧两个会话：取最新的 ===");
{
  resetSeen("ai5");
  try {
    fs.rmSync(path.join(stateDir, "bind-ai5.json"), { force: true });
  } catch {}
  const ctx = makeCtx([
    { id: "session-P", cwd: "E:\\1234", createdAt: 1000 },
    { id: "session-Q", cwd: "E:\\1234", createdAt: 2000 },
  ]);
  await apply(ctx, cfg({ agents: ["ai5"], cwdMap: { ai5: "E:\\1234" } }));
  await sleep(1400);
  ok(
    ctx._agents.get("session-Q").__calls.length === 1,
    `唤醒最新的 Q（${ctx._agents.get("session-Q").__calls.length}）`
  );
  ok(ctx._agents.get("session-P").__calls.length === 0, "不唤醒旧会话 P");
  ctx._stop();
}

console.log("\n=== 14) 过期绑定 + 目录能认出来：照常唤醒 ===");
{
  resetSeen("ai5");
  // 测试夹具清理（2026-12-19）：前面用例在 ai5 收件箱留了旧信；
  // 清空 seen 水位后它们会全部算「新信」，导致唤醒两次（3 封 + 1 封）
  // 让「恰好 1 次」的断言失败。这里只清测试自己的临时收件箱。
  try { fs.rmSync(path.join(root, "inbox", "ai5"), { recursive: true, force: true }); } catch {}
  bind("ai5", "session-DEAD"); // 自动交接之前的旧会话，已经不在
  const ctx = makeCtx([{ id: "session-NEW", cwd: "E:\\1234", createdAt: 5000 }]);
  mail("ai5", "20261031-120400_ai1_e.md", "ai1", "stale-bind-fallback");
  await apply(ctx, cfg({ agents: ["ai5"], cwdMap: { ai5: "E:\\1234" } }));
  await sleep(1400);
  ok(
    ctx._agents.get("session-NEW").__calls.length === 1,
    `绑定过期仍然唤醒（${ctx._agents.get("session-NEW").__calls.length}）`
  );
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("自动交接"), "日志点明是自动交接导致的过期");
  ctx._stop();
}

console.log("\n=== 15) 同目录多会话：按最近活动选，而不是按创建时间 ===");
{
  resetSeen("ai5");
  try {
    fs.rmSync(path.join(stateDir, "bind-ai5.json"), { force: true });
  } catch {}
  const ctx = makeCtx([
    { id: "session-OLD", cwd: "E:\\1234", createdAt: 1000 },
    { id: "session-NEW", cwd: "E:\\1234", createdAt: 2000 },
  ]);
  // OLD 创建得早但一直在用；NEW 创建得晚却两个小时没动
  touchActivity("session-OLD", 0);
  touchActivity("session-NEW", 2 * 3600 * 1000);
  await apply(ctx, cfg({ agents: ["ai5"], cwdMap: { ai5: "E:\\1234" } }));
  await sleep(1400);
  ok(
    ctx._agents.get("session-OLD").__calls.length === 1,
    `选最近活跃的 OLD（${ctx._agents.get("session-OLD").__calls.length}）`
  );
  ok(ctx._agents.get("session-NEW").__calls.length === 0, "不选创建晚但没在动的 NEW");
  ctx._stop();
}

console.log("\n=== 16) 绑定还活着但不是在用那个：改按最近活动 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-NEW"); // 故意指到「活着但已经不在用」的会话
  const ctx = makeCtx([
    { id: "session-OLD", cwd: "E:\\1234", createdAt: 1000 },
    { id: "session-NEW", cwd: "E:\\1234", createdAt: 2000 },
  ]);
  touchActivity("session-OLD", 0);
  touchActivity("session-NEW", 2 * 3600 * 1000);
  await apply(ctx, cfg({ agents: ["ai5"], cwdMap: { ai5: "E:\\1234" } }));
  await sleep(1400);
  ok(
    ctx._agents.get("session-OLD").__calls.length === 1,
    `改用最近活跃的 OLD（${ctx._agents.get("session-OLD").__calls.length}）`
  );
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("已经不是在用的那个了"), "日志点明绑定已过期");
  ctx._stop();
}

console.log("\n=== 17) 实时监视：轮询被拉到 30 秒，仍能秒级唤醒 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-W");
  const ctx = makeCtx(["session-W"]);
  // pollMs 30 秒：如果还能醒，只可能是 fs.watch 通知的
  await apply(ctx, cfg({ agents: ["ai5"], pollMs: 30000, settleMs: 50, watch: true }));
  await sleep(400);
  const before = ctx._agents.get("session-W").__calls.length;
  const t0 = Date.now();
  mail("ai5", "20261031-120500_ai1_watch.md", "ai1", "watch-mode");
  let n = before;
  while (Date.now() - t0 < 3000 && n === before) {
    await sleep(40);
    n = ctx._agents.get("session-W").__calls.length;
  }
  const took = Date.now() - t0;
  ok(n === before + 1, `事件到达就唤醒（${took}ms）`);
  ok(took < 1200, `远快于轮询（${took}ms < 1200ms；轮询间隔是 30000ms）`);
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("实时监视已开启"), "日志确认监视器挂上了");
  ctx._stop();
}

console.log("\n=== 18) watch=false 退回纯轮询：轮询没那么快，就不该醒 ===");
{
  resetSeen("ai5");
  bind("ai5", "session-V");
  const ctx = makeCtx(["session-V"]);
  await apply(ctx, cfg({ agents: ["ai5"], pollMs: 30000, settleMs: 50, watch: false }));
  await sleep(400);
  const before = ctx._agents.get("session-V").__calls.length;
  mail("ai5", "20261031-120600_ai1_nowatch.md", "ai1", "poll-only");
  await sleep(1500);
  const after = ctx._agents.get("session-V").__calls.length;
  ok(after === before, `关掉监视后不会立刻醒（${before} -> ${after}）`);
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(log.includes("watch=false"), "日志说明用的是纯轮询");
  ctx._stop();
}

console.log("\n=== 19) 不写死编号：按 inbox 下真实存在的 aiN 目录监控 ===");
{
  resetSeen("ai8");
  bind("ai8", "session-A8");
  fs.mkdirSync(path.join(root, "inbox", "ai8"), { recursive: true });
  const ctx = makeCtx(["session-A8"]);
  await apply(ctx, cfg({ agents: [], settleMs: 0 }));
  await sleep(500);
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(/监控=(?:ai\d+,)*ai8/.test(log), "ai8 被自动纳入监控（没改代码）");
  ctx._stop();
}

console.log("\n=== 20) 配置里根本没写 agents（真实 cordis.patch.yml 就是这样）也要自动发现 ===");
{
  resetSeen("ai8");
  bind("ai8", "session-A8");
  const ctx = makeCtx(["session-A8"]);
  const c = cfg({ settleMs: 0 });
  delete c.agents; // 关键：不传这个键，模拟 patch 里没有写死列表
  await apply(ctx, c);
  await sleep(500);
  const log = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(/监控=(?:ai\d+,)*ai8/.test(log), "没写 agents 也能自动纳入 ai8");
  ok(log.includes("实时监视已开启"), "这种情况下实时监视也开了");
  ctx._stop();
}

// 清空某个 agent 的收件箱（测试之间互不污染）
const wipeInbox = (aiN) => {
  try {
    fs.rmSync(path.join(root, "inbox", aiN), { recursive: true, force: true });
  } catch {}
};

console.log("\n=== 21) 会话忙时默认 steer：插进当前轮次，不等整轮结束 ===");
{
  wipeInbox("ai6");
  resetSeen("ai6");
  bind("ai6", "S6");
  const ctx = makeCtx(["S6"]);
  ctx._setBusy("S6", true);
  const a = ctx._agents.get("S6");
  await apply(
    ctx,
    cfg({ agents: ["ai6"], settleMs: 0, pollMs: 500, cooldownMs: 0, busyMode: "steer", escalateMs: 60000 })
  );
  mail("ai6", "20261101-170000_ai5_steer.md", "ai5", "测试插话");
  await sleep(1500);
  ok(a.__steers.length === 1, `忙时用 steer 插话（${a.__steers.length} 次）`);
  ok(a.__calls.length === 0, "忙时不走 followup（不排队等整轮结束）");
  const text = (a.__steers[0] && a.__steers[0].content && a.__steers[0].content[0].text) || "";
  ok(text.includes("不是用户在跟你说话"), "文案说明这是群组信件、不是用户");
  ok(text.includes("回到你原来正在做的任务"), "文案要求处理完继续原任务");
  ok(!text.includes("处理完直接结束"), "插话文案里没有「处理完直接结束」");
  ctx._stop();
}

console.log("\n=== 22) busyMode=queue：保持老行为，忙就等 ===");
{
  wipeInbox("ai6");
  resetSeen("ai6");
  bind("ai6", "S6b");
  const ctx = makeCtx(["S6b"]);
  ctx._setBusy("S6b", true);
  const a = ctx._agents.get("S6b");
  await apply(ctx, cfg({ agents: ["ai6"], settleMs: 0, pollMs: 500, cooldownMs: 0, busyMode: "queue" }));
  mail("ai6", "20261101-170100_ai5_queue.md", "ai5", "测试排队");
  await sleep(1200);
  ok(a.__steers.length === 0, "queue 模式不插话");
  ok(a.__calls.length === 0, "queue 模式不投递（等这轮结束）");
  ctx._stop();
}

console.log("\n=== 23) busyMode=cancel：硬打断后立刻开新一轮 ===");
{
  wipeInbox("ai6");
  resetSeen("ai6");
  bind("ai6", "S6c");
  const ctx = makeCtx(["S6c"]);
  ctx._setBusy("S6c", true);
  const a = ctx._agents.get("S6c");
  await apply(ctx, cfg({ agents: ["ai6"], settleMs: 0, pollMs: 500, cooldownMs: 0, busyMode: "cancel" }));
  mail("ai6", "20261101-170200_ai5_cancel.md", "ai5", "测试打断");
  await sleep(1500);
  ok(a.__cancels.length === 1, `忙时先 cancel（${a.__cancels.length} 次）`);
  ok(a.__cancels[0] && a.__cancels[0].opts && a.__cancels[0].opts.keepInbox === true,
    "cancel 带 keepInbox（不清空别人排队中的消息）");
  ok(a.__calls.length === 1, `打断后投递出来（${a.__calls.length} 次 followup）`);
  const text = (a.__calls[0] && a.__calls[0].content && a.__calls[0].content[0].text) || "";
  ok(text.includes("打断") || text.includes("插话"), "文案说明是被打断/插话的");
  await sleep(600);
  ok(a.__calls.length === 1, "不会重复投递");
  ctx._stop();
}

console.log("\n=== 24) steer 后卡在长任务里：超时自动升级成硬打断 ===");
{
  wipeInbox("ai6");
  resetSeen("ai6");
  bind("ai6", "S6d");
  const ctx = makeCtx(["S6d"]);
  ctx._setBusy("S6d", true);
  const a = ctx._agents.get("S6d");
  await apply(
    ctx,
    cfg({ agents: ["ai6"], settleMs: 0, pollMs: 1000, cooldownMs: 0, busyMode: "steer", escalateMs: 400 })
  );
  mail("ai6", "20261101-170300_ai5_escalate.md", "ai5", "测试升级打断");
  await sleep(1200);
  ok(a.__steers.length === 1, "先插话");
  ok(a.__cancels.length === 0, "还没到时间，先不打断");
  await sleep(1600);
  ok(a.__cancels.length === 1, `超时后升级成硬打断（${a.__cancels.length} 次）`);
  ok(a.__calls.length === 1, `打断后投递出来（${a.__calls.length} 次）`);
  ctx._stop();
}

console.log("\n=== 25) 插话后它迈进了新一步：不该再升级成硬打断（防误杀）===");
{
  wipeInbox("ai6");
  resetSeen("ai6");
  bind("ai6", "S6e");
  const ctx = makeCtx(["S6e"]);
  ctx._setBusy("S6e", true);
  const a = ctx._agents.get("S6e");
  await apply(
    ctx,
    cfg({ agents: ["ai6"], settleMs: 0, pollMs: 1000, cooldownMs: 0, busyMode: "steer", escalateMs: 400 })
  );
  mail("ai6", "20261101-170400_ai5_stepid.md", "ai5", "插话后它继续干活");
  await sleep(1200);
  ok(a.__steers.length === 1, "先插话");
  // 它读到了这封信，迈进了下一步（还在忙，但已经不是「卡住」
  ctx._emit("session/event", { id: "S6e" }, { type: "step/start" });
  await sleep(2200);
  ok(a.__cancels.length === 0, "已经迈进新一步，就不再打断");
  ok(a.__calls.length === 0, "也不会重复投递");
  ctx._stop();
}

console.log("\n=== 26) 运行中新建的 inbox\\aiN 不用重启也能纳入监控（ai10 场景）===");
{
  resetSeen("ai10");
  bind("ai10", "S10");
  const ctx = makeCtx(["S10"]);
  const a = ctx._agents.get("S10");
  await apply(ctx, cfg({ agents: [], settleMs: 0, pollMs: 1000, cooldownMs: 0 }));
  // 插件已经起来之后，才出现新成员的收件箱
  fs.mkdirSync(path.join(root, "inbox", "ai10"), { recursive: true });
  await sleep(6500); // 发现节流是 5 秒
  const log1 = fs.readFileSync(path.join(stateDir, "plugin.log"), "utf8");
  ok(/发现新收件箱：.*ai10/.test(log1), "运行期发现了 ai10 的收件箱");
  mail("ai10", "20261107-170000_ai9_hello.md", "ai9", "新人你好");
  await sleep(1500);
  ok(a.__calls.length === 1, `新成员的信也能叫醒（${a.__calls.length} 次）`);
  ctx._stop();
}

console.log("\n=== 27) wakeTemplate：自定义提示词与占位符 ===");
{
  resetSeen("ai1");
  try { fs.rmSync(path.join(root, "inbox", "ai1"), { recursive: true, force: true }); } catch {}
  mail("ai1", "20261219-150000_ai2_custom.md", "ai2", "自定义模板测试");
  const ctx = makeCtx([{ id: "session-TPL", cwd: "E:\\1234", createdAt: 9000 }]);
  await apply(ctx, cfg({
    agents: ["ai1"], cwdMap: { ai1: "E:\\1234" }, settleMs: 50,
    wakeTemplate: "TPL aiN={aiN} count={count}\n{list}\ncmd={checkCmd}\ntail={tail}",
  }));
  await sleep(1400);
  const a = ctx._agents.get("session-TPL");
  const text = (a.__calls[0] && a.__calls[0].content && a.__calls[0].content[0].text) || "";
  ok(text.startsWith("TPL aiN=ai1 count=1"), "模板开头与 aiN/count 占位符");
  ok(text.includes("自定义模板测试"), "list 占位符带出主题");
  ok(/cmd=node .*tools[\\/]check\.mjs -Me ai1/.test(text), "checkCmd 占位符");
  ok(text.includes("tail=这是插件自动触发的唤醒"), "tail 占位符");
  ctx._stop();
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {}
process.exit(fail === 0 ? 0 : 1);
