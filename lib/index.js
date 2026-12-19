// dsh-agent-mailbox —— 信箱唤醒插件（宿主端）
//
// 作用：监视 <root>/inbox/aiN/（Linux 上 root=/TASK/1），发现新邮件就往那个会话注入一条 user 消息，
//       让它去读信。空闲时直接开一轮；会话正忙时按 busyMode 处理：
//         steer（默认）= 插进当前轮次（agent.steer），不打断正在跑的工具；
//         cancel       = 立刻硬打断（等价于按停止键）再开新一轮；
//         queue        = 老行为，等这一轮结束。
//       插话超过 escalateMs 还没被读到（卡在长工具里），自动升级成硬打断。
//
// 监视方式：默认 fs.watch 实时监听（Windows 底层 ReadDirectoryChangesW，
//       事件到判定通常几十毫秒），轮询只当兜底（Windows 上 fs.watch 偶尔
//       会漏事件，也可能在某些网络盘上不可用）。watch=config 可切回纯轮询。
//
// 边界（很重要，别指望它做超出范围的事）：
//   1. 只会唤醒「当前活着」的会话。会话没打开（agent 不在 ctx.agents 里）时
//      不唤醒、不重启、不 resume —— 只记一行日志。这是故意的：
//      resume 需要完整 agent 装配，猜错了会把会话搞坏。
//   2. 不判断邮件「该不该处理」，只判断「有没有新邮件」。是否回信、是否归档，
//      由被唤醒的 agent 按 RULES.md 自己决定。
//   3. 有冷却时间和每小时上限，防止两个 agent 互相回信形成无限循环。
//   4. 默认 dryRun=true：只写日志，不注入。确认日志正常后再关掉。
//
// 身份映射：agent 自己用 tools\mailbox-bind.cmd 把 $env:DSH_SESSION_ID 写进
// state\mailbox\bind-<aiN>.json。插件按 sessionId 精确定位，不靠工作目录猜 ——
// 这台机器上多个会话共用一个工作目录，猜一定会猜错。

const name = "agent-mailbox";
const inject = ["agents"];
const SOURCE_KIND = "plugin:agent-mailbox";
const VERSION = "0.7.0";

// ── 纯数据 / 纯函数（模块顶层，不碰 Node 内置，保证任何加载路径都能 parse）──

function _deepFreeze(obj) {
  if (obj === null || obj === undefined) return obj;
  const t = typeof obj;
  if (t !== "object" && t !== "function") return obj;
  for (const key of Object.keys(obj)) _deepFreeze(obj[key]);
  return Object.freeze(obj);
}

export function createUserMessage(input) {
  const clone =
    typeof structuredClone === "function"
      ? structuredClone(input)
      : JSON.parse(JSON.stringify(input));
  const msg = {
    ...clone,
    role: "user",
    id: globalThis.crypto.randomUUID(),
  };
  return _deepFreeze(msg);
}

const DEFAULT_AGENTS = ["ai1", "ai2", "ai3", "ai4", "ai5", "ai6", "ai7"];

const CONFIG_DEFAULTS = {
  enabled: true,
  dryRun: true, // 保守默认：先只看日志
  root: "/TASK/1",
  // 实时监视（fs.watch）。关掉就退回纯轮询。
  watch: true,
  // 轮询兜底间隔：实时监视开着时它只负责「万一漏了事件」。
  pollMs: 3000,
  cooldownMs: 60000,
  maxPerHour: 20,
  // 会话正忙（正在跑 turn）时怎么办：
  //   "steer"  = 插进当前轮次（agent.steer），下一步就能读到；不打断正在跑的
  //              工具，所以不会把编译/推送劈成两半。默认。
  //   "cancel" = 立刻硬打断（等价于按停止键），再用这封信开新一轮。
  //   "queue"  = 老行为：等这一轮整个结束（可能几分钟）。
  busyMode: "steer",
  // steer 之后过了这么久还没被读到（说明卡在长工具里），就升级成硬打断。
  // 0 = 永不升级，只用 steer。默认 60 秒。
  escalateMs: 60000,
  // 文件落地后至少等这么久才读，避开「写了一半」。写邮件是一次 WriteAllText，
  // 几毫秒就完事，所以 600ms 足够宽；纯轮询时代要 1500ms 是因为还要覆盖
  // 「写入时间戳」与「轮询时刻」错开的窗口。
  settleMs: 600,
  maxListed: 3,
  // 故意不给 agents 默认值：不给才会走下面的「按 root\inbox\aiN 自动发现」。
  // （这里若写 DEFAULT_AGENTS，自动发现就永远进不去，ai8 这类新成员会被漏掉。）
  // 兜底识别：没显式绑定时，按「这个 aiN 固定用哪个工作目录」来找活着的会话。
  // 只在「该目录下恰好有一个活会话」时才认；有多个就跳过并记日志，绝不猜。
  // 空着也能用，只是没绑定的 agent 一律唤不醒。
  cwdMap: {},
  // 可选：自定义「唤醒注入给会话的提示词」。留空 = 用内置文案（见 buildPrompt）。
  // 支持占位符：{aiN} {count} {list} {checkCmd} {rules} {board} {adb} {toolsIndex} {tail}
  // 例：
  // wakeTemplate: |
  //   [mailbox] {aiN} 有 {count} 封新信：
  //   {list}
  //   请运行 {checkCmd} 读取并处理。
  //   {tail}
  wakeTemplate: "",
};

const HOUR_MS = 3600000;
const LOG_MAX_BYTES = 512 * 1024;

// 解析邮件头的四行式 From / Subject / Time
export function parseMailHeader(text) {
  const out = { from: "", subject: "", time: "" };
  if (typeof text !== "string" || text.length === 0) return out;
  const head = text.slice(0, 2000);
  const pick = (re) => {
    const m = head.match(re);
    return m ? m[1].trim() : "";
  };
  out.from = pick(/^From:\s*(.+)$/m);
  out.subject = pick(/^Subject:\s*(.+)$/m);
  out.time = pick(/^Time:\s*(.+)$/m);
  return out;
}

// ── apply ──────────────────────────────────────────────────────────────

export async function apply(ctx, config = {}) {
  // 整个插件包在 try/catch 里：插件出任何问题都不许影响 DSH 启动。
  try {
    const cfg = { ...CONFIG_DEFAULTS, ...(config || {}) };

    const [fs, nodePath, os] = await Promise.all([
      import("node:fs"),
      import("node:path"),
      import("node:os"),
    ]);

    // 默认监控哪些收件箱：按 root\inbox 下真实存在的 aiN 目录来定，不再写死编号。
    // 新成员（ai8、ai9…）只要报到建了收件箱就能被监视，不用改代码、也不会漏。
    // 只有配置里显式给了 agents（cordis.patch.yml / config.json 的启动默认值）才用它。
    // 自动发现开着时，**运行期间**新出现的 inbox\aiN 也会被加进来（不必重启 DSH）。
    const discoverOn = !Array.isArray(config && config.agents) || config.agents.length === 0;
    const listInboxes = () => {
      try {
        return fs
          .readdirSync(nodePath.join(String(cfg.root), "inbox"), { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^ai\d+$/.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
      } catch {
        /* inbox 不存在就退回内置列表 */
        return [];
      }
    };
    if (discoverOn) {
      const found = listInboxes();
      cfg.agents = found.length > 0 ? found : DEFAULT_AGENTS;
    }

    const root = String(cfg.root);
    const stateDir = nodePath.join(root, "state", "mailbox");
    const logFile = nodePath.join(stateDir, "plugin.log");

    try {
      fs.mkdirSync(stateDir, { recursive: true });
    } catch (e) {
      console.error(`[agent-mailbox] 建不了状态目录 ${stateDir}: ${e.message}`);
      return;
    }

    // ── 日志（同时进 DSH 控制台和状态目录里的文件）────────────────────
    const log = (level, msg) => {
      const line = `${new Date().toISOString()} [${level}] ${msg}`;
      try {
        if (fs.existsSync(logFile) && fs.statSync(logFile).size > LOG_MAX_BYTES) {
          fs.writeFileSync(logFile, `--- 日志超限，轮转于 ${line} ---\n`, "utf8");
        }
        fs.appendFileSync(logFile, line + "\n", "utf8");
      } catch {
        /* 日志写不进去也不能让插件崩 */
      }
      if (level === "ERROR") console.error(`[agent-mailbox] ${msg}`);
      else if (level === "WARN") console.warn(`[agent-mailbox] ${msg}`);
      else console.info(`[agent-mailbox] ${msg}`);
    };

    // ── 小工具 ────────────────────────────────────────────────────────
    const readJson = (file) => {
      try {
        if (!fs.existsSync(file)) return null;
        // 去掉可能的 BOM：PS 5.1 的 Set-Content -Encoding UTF8 会写 BOM，
        // 而 JSON.parse 不认它，会直接抛错 —— 那样绑定会被静默忽略，很难查。
        const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        return JSON.parse(raw);
      } catch {
        return null;
      }
    };

    const writeJson = (file, obj) => {
      try {
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
        fs.renameSync(tmp, file);
      } catch (e) {
        log("WARN", `写 ${file} 失败: ${e.message}`);
      }
    };

    const bindFile = (aiN) => nodePath.join(stateDir, `bind-${aiN}.json`);
    const seenFile = (aiN) => nodePath.join(stateDir, `seen-${aiN}.json`);

    // 同一条提示只记一次，避免每 3 秒刷屏
    const _noted = new Map();
    const noteOnce = (key, msg) => {
      if (_noted.get(key) === msg) return;
      _noted.set(key, msg);
      log("INFO", msg);
    };

    // ── 运行时热配置：改 state\mailbox\config.json 不用重启 DSH ──────
    // 只允许覆盖这几个键，防止写错把 root 之类搞乱。
    const HOT_KEYS = [
      "enabled",
      "dryRun",
      "cooldownMs",
      "maxPerHour",
      "settleMs",
      "cwdMap",
      "busyMode",
      "escalateMs",
    ];
    let overrides = {};
    let overridesMtime = 0;
    const overridesFile = nodePath.join(stateDir, "config.json");
    const reloadOverrides = () => {
      try {
        if (!fs.existsSync(overridesFile)) return;
        const m = fs.statSync(overridesFile).mtimeMs;
        if (m === overridesMtime) return;
        overridesMtime = m;
        const raw = fs.readFileSync(overridesFile, "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw);
        const next = {};
        for (const k of HOT_KEYS) if (parsed && parsed[k] !== undefined) next[k] = parsed[k];
        overrides = next;
        log("INFO", `热配置生效：${Object.keys(next).join(", ") || "(空)"}`);
      } catch (e) {
        // 解析失败保留旧配置，不要因为写错一个字符就停摆
        noteOnce("hot", `config.json 解析失败，继续用旧配置: ${e.message}`);
      }
    };
    const opt = (k) => (overrides[k] !== undefined ? overrides[k] : cfg[k]);

    // ── 路径比较：Windows 大小写/斜杠不敏感；Linux 只统一斜杠、区分大小写 ──
    const isWinPath = process.platform === "win32";
    const normPath = (p) => {
      if (typeof p !== "string") return "";
      let s = p.replace(/\\/g, "/").replace(/\/+$/, "");
      if (isWinPath) s = s.toLowerCase();
      return s;
    };

    // ── 找出 aiN 对应哪个活会话 ──────────────────────────────────────
    // 优先显式绑定（bind-aiN.json），其次按 cwdMap 兜底。
    //
    // 这里有一条硬规矩：**过期绑定绝不能把人永久静音**。
    // 开着自动交接（auto-handoff）的会话，每过一段上下文就会换成一个新
    // sessionId，旧绑定必然失效。如果这时还拿着旧 id 去 get()，结果是
    // 每轮都"会话没打开，跳过"，而 cwdMap 明明能认出来 —— 所以绑定失效时
    // 必须继续往下找，而不是直接返回。
    const sessionCwd = (a) =>
      (a && a.session && a.session.header && a.session.header.cwd) || "";

    const isSubagentSession = (a) => {
      const h = a && a.session && a.session.header;
      return Boolean(h && h.origin === "subagent");
    };

    const createdAtOf = (a) => {
      const h = a && a.session && a.session.header;
      const v = Number(h && h.createdAt);
      return Number.isFinite(v) ? v : 0;
    };

    // 1472850000000 -> "10-31 19:00:00"（本地时间，仅用于日志可读）
    const fmtTime = (ms) => {
      if (!ms) return "?";
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, "0");
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };

    // 「最近一次活动」比 createdAt 可靠得多：自动交接会造出好几个活会话，
    // 但只有**正在被用**的那个会一直写。DSH 给每个会话维护一个投影缓存
    // （<dsh home>\storages\session_projcache\sessions\<id>.json），它的 mtime
    // 就是活动时间。实测 2026-11-01：ai5 有 5 个活会话，createdAt 最新的那个
    // 15:58 就不动了，真正在用的是缓存一直被写的那个（16:01 还在写）。
    const dshHome = process.env.DSH_HOME || nodePath.join(os.homedir(), ".dsh");
    const projCacheDir = nodePath.join(dshHome, "storages", "session_projcache", "sessions");
    const lastActivityMs = (sessionId) => {
      try {
        return fs.statSync(nodePath.join(projCacheDir, `${sessionId}.json`)).mtimeMs;
      } catch {
        return 0;
      }
    };

    // 从同一个工作区的多个活会话里挑出「现在在用的那个」：
    // 先比最近活动时间，并列时再比创建时间。
    const pickActive = (hits) =>
      hits
        .map((a) => ({ id: a.id, act: lastActivityMs(a.id), created: createdAtOf(a) }))
        .sort((x, y) => y.act - x.act || y.created - x.created)[0];

    const resolveBinding = (aiN) => {
      const explicit = readJson(bindFile(aiN));
      const boundId = explicit && explicit.sessionId ? explicit.sessionId : null;

      let live = [];
      try {
        live = ctx.agents.list() || [];
      } catch {
        live = [];
      }
      const alive = (id) => Boolean(ctx.agents.get(id));

      const map = opt("cwdMap") || {};
      const want = map[aiN];
      const hits = want
        ? live
            .filter((a) => !isSubagentSession(a))
            .filter((a) => normPath(sessionCwd(a)) === normPath(want))
        : [];

      // 1) 显式绑定：会话还活着，且它确实是这个工作区里「最近在用的那个」才认。
      //    只判活不够 —— 交接后旧会话常常还开着，认死它就会一直唤醒一个没人看的会话。
      if (boundId && !alive(boundId)) {
        noteOnce(
          `stale:${aiN}:${boundId}`,
          `${aiN} 的绑定 ${boundId} 已不在（多半是自动交接换了会话），改按工作目录找`
        );
      }
      if (boundId && alive(boundId)) {
        if (hits.length === 0) return { sessionId: boundId, via: "bind" };
        const top = pickActive(hits);
        if (top && top.id === boundId) return { sessionId: boundId, via: "bind" };
        noteOnce(
          `bind-stale:${aiN}:${boundId}:${top && top.id}`,
          `${aiN} 的绑定 ${boundId} 已经不是在用的那个了（在用的是 ${top ? top.id : "?"}），改按最近活动找`
        );
      }

      if (hits.length === 0) return null;
      if (hits.length === 1) {
        noteOnce(`auto:${aiN}`, `${aiN} 按工作目录认出会话 ${hits[0].id}（未显式绑定）`);
        return { sessionId: hits[0].id, via: "cwdMap" };
      }

      const top = pickActive(hits);
      noteOnce(
        `multi:${aiN}:${top.id}`,
        `${aiN} 的工作目录 ${want} 下有 ${hits.length} 个活会话（自动交接留下的），` +
          `按最近活动取 ${top.id}（最近活动 ${fmtTime(top.act)}，建于 ${fmtTime(top.created)}）`
      );
      return { sessionId: top.id, via: "cwdMap-active" };
    };

    // ── 运行态 ────────────────────────────────────────────────────────
    const busySessions = new Set(); // 正在跑 turn 的 sessionId
    const lastWakeAt = new Map(); // aiN -> ms
    const wakeTimes = new Map(); // aiN -> number[]（近一小时）
    const skipped = new Map(); // aiN -> 上次跳过原因（用于状态接口）
    // 已经用 steer 插进去、但还没被读到的信：aiN -> { sessionId, at, fresh }
    // 用来做「插话多久还没反应就升级成硬打断」。
    const pendingSteer = new Map();

    // ── 邮件扫描 ──────────────────────────────────────────────────────
    const listMail = (dir) => {
      const out = [];
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        if (!ent.name.endsWith(".md")) continue;
        const full = nodePath.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          out.push({ name: ent.name, mtime: st.mtimeMs, size: st.size, full });
        } catch {
          /* 文件刚好被删，跳过 */
        }
      }
      out.sort((a, b) => a.mtime - b.mtime);
      return out;
    };

    const headerOf = (file) => {
      try {
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(2048);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          return parseMailHeader(buf.subarray(0, n).toString("utf8"));
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return { from: "", subject: "", time: "" };
      }
    };

    // how: "idle"（本来空闲）| "steer"（插话进正在跑的轮次）| "cancel"（硬打断后重开一轮）
    const buildPrompt = (aiN, fresh, how = "idle") => {
      const newest = fresh[fresh.length - 1];
      const hdr = headerOf(newest.full);
      const shown = fresh.slice(-Math.max(1, Number(cfg.maxListed) || 3));
      const lines = shown.map((f) => {
        const h = headerOf(f.full);
        return `  · ${h.from || "?"}：${h.subject || f.name}`;
      });
      const tail =
        how === "idle"
          ? [
              `这是插件自动触发的唤醒，不代表用户在等你。`,
              `处理完直接结束，不用向 ai1 或用户汇报。`,
            ]
          : [
              `你刚被这封群组信件打断（或插话）。`,
              `处理完这封信之后，**回到你原来正在做的任务继续做**：从中断处接着来，`,
              `不要重头再来，也不要因为收到信就把原任务丢下。原任务如果被中断在半路`,
              `（编译到一半、推到一半、测到一半），先确认落盘结果再继续。`,
            ];
      if (typeof cfg.wakeTemplate === "string" && cfg.wakeTemplate.trim() !== "") {
        const vars = {
          aiN,
          count: String(fresh.length),
          list: lines.join("\n"),
          checkCmd: `node ${nodePath.join(root, "tools", "check.mjs")} -Me ${aiN}`,
          rules: nodePath.join(root, "RULES.md"),
          board: nodePath.join(root, "board.md"),
          adb: nodePath.join(root, "adb", "holder"),
          toolsIndex: nodePath.join(root, "shared", "tools", "INDEX.md"),
          tail: tail.join("\n"),
        };
        return cfg.wakeTemplate.replace(/\{(aiN|count|list|checkCmd|rules|board|adb|toolsIndex|tail)\}/g,
          (_, k) => (vars[k] === undefined ? "" : vars[k]));
      }
      return [
        `[agent-mailbox] ${aiN} 的收件箱有 ${fresh.length} 封新邮件。`,
        ...lines,
        ``,
        `这是交流区里其他 AI 写给你的信，不是用户在跟你说话。`,
        `读取并处理：node ${nodePath.join(root, "tools", "check.mjs")} -Me ${aiN}`,
        `按 ${nodePath.join(root, "RULES.md")} 办（该回信就回信，该归档就归档）。`,
        `要动手用硬件、或要下载工具之前，先看 ${nodePath.join(root, "board.md")}、${nodePath.join(root, "adb", "holder")} 和 ${nodePath.join(root, "shared", "tools", "INDEX.md")} ——`,
        `别人占了什么、已经下过什么都在那儿，别重复下载、别抢设备。`,
        ``,
        ...tail,
      ].join("\n");
    };

    const withinHour = (aiN, now) =>
      (wakeTimes.get(aiN) || []).filter((t) => now - t < HOUR_MS);

    // 会话是不是正在跑：优先用 agent.status（宿主自己维护的真相），
    // 拿不到再退回我们自己从 session/event 记的集合。
    const agentBusy = (agent, sessionId) => {
      try {
        if (agent && typeof agent.status === "string") return agent.status !== "idle";
      } catch {
        /* 拿不到就退回事件集合 */
      }
      return busySessions.has(sessionId);
    };

    const msgFor = (aiN, fresh, how) =>
      createUserMessage({
        content: [{ type: "text", text: buildPrompt(aiN, fresh, how) }],
        source: { kind: SOURCE_KIND },
      });

    // 硬打断：等价于按停止键（cancel），等它真正停下来，再用这封信开新一轮。
    // 注意 cancel 默认会清空收件箱（排队中的别的消息也一起丢），所以带 keepInbox。
    const hardInterrupt = (aiN, sessionId, agent, fresh, why) => {
      try {
        agent.cancel(
          { kind: SOURCE_KIND, reason: `mailbox:${why}` },
          { keepInbox: true }
        );
      } catch (e) {
        log("WARN", `打断 ${aiN}（${sessionId}）失败，退回排队: ${e.message}`);
        try {
          agent.followup(msgFor(aiN, fresh, "idle"));
        } catch {
          /* 实在发不进去就算了 */
        }
        return false;
      }
      const send = () => {
        const a = ctx.agents.get(sessionId);
        if (!a) return;
        try {
          a.followup(msgFor(aiN, fresh, "cancel"));
          log("INFO", `已打断并投递 ${aiN}（${sessionId}）：${fresh.length} 封新邮件（${why}）`);
        } catch (e) {
          log("ERROR", `打断后投递 ${aiN} 失败: ${e.message}`);
        }
      };
      // whenIdle 等它停稳；万一 whenIdle 不返回，用 8 秒兜底，别把信弄丢。
      try {
        const p = typeof agent.whenIdle === "function" ? agent.whenIdle() : null;
        if (p && typeof p.then === "function") {
          let done = false;
          const once = () => {
            if (done) return;
            done = true;
            send();
          };
          p.then(once, once);
          const t = setTimeout(once, 8000);
          if (typeof t.unref === "function") t.unref();
        } else {
          send();
        }
      } catch {
        send();
      }
      return true;
    };

    // 把信送到目的地：空闲→followup；忙→按 busyMode 决定插话 / 打断 / 排队。
    const deliver = (aiN, sessionId, agent, fresh) => {
      const busy = agentBusy(agent, sessionId);
      const mode = String(opt("busyMode") || "steer").toLowerCase();

      if (!busy) {
        agent.followup(msgFor(aiN, fresh, "idle"));
        pendingSteer.delete(aiN);
        return { how: "followup" };
      }

      if (mode === "queue") return { how: "queued" };

      if (mode === "cancel") {
        const ok = hardInterrupt(aiN, sessionId, agent, fresh, "busyMode=cancel");
        pendingSteer.delete(aiN);
        return { how: ok ? "cancel" : "queued" };
      }

      // 默认：steer，插进当前轮次，不打断正在跑的工具。
      try {
        agent.steer(msgFor(aiN, fresh, "steer"));
      } catch (e) {
        log("WARN", `${aiN} 插话失败，退回排队: ${e.message}`);
        return { how: "queued" };
      }
      pendingSteer.set(aiN, { sessionId, at: Date.now(), fresh });
      return { how: "steer" };
    };

    const wake = (aiN, sessionId, agent, fresh) => {
      const now = Date.now();
      const newestMtime = fresh[fresh.length - 1].mtime;

      if (opt("dryRun")) {
        log(
          "INFO",
          `[dryRun] 本应唤醒 ${aiN}（${sessionId}）：${fresh.length} 封新邮件，最新 ${fresh[fresh.length - 1].name}`
        );
        // dryRun 也推进 seen，否则每 3 秒报一次同样的内容
        writeJson(seenFile(aiN), {
          lastSeenMtime: newestMtime,
          lastWakeAt: now,
          lastWakeFile: fresh[fresh.length - 1].name,
          dryRun: true,
        });
        lastWakeAt.set(aiN, now);
        return;
      }

      let how;
      try {
        how = deliver(aiN, sessionId, agent, fresh).how;
      } catch (e) {
        log("ERROR", `唤醒 ${aiN} 失败（${sessionId}）: ${e.message}`);
        return;
      }

      lastWakeAt.set(aiN, now);
      const hist = withinHour(aiN, now);
      hist.push(now);
      wakeTimes.set(aiN, hist);
      writeJson(seenFile(aiN), {
        lastSeenMtime: newestMtime,
        lastWakeAt: now,
        lastWakeFile: fresh[fresh.length - 1].name,
      });
      const verb =
        how === "steer" ? "已插话" : how === "cancel" ? "已打断并投递" : "已唤醒";
      log("INFO", `${verb} ${aiN}（${sessionId}）：${fresh.length} 封新邮件`);
    };

    // ── 单个 agent 的检查 ─────────────────────────────────────────────
    const checkAgent = (aiN, now) => {
      const inbox = nodePath.join(root, "inbox", aiN);
      if (!fs.existsSync(inbox)) return;

      const files = listMail(inbox);
      if (files.length === 0) return;

      const newest = files[files.length - 1];
      const seen = readJson(seenFile(aiN)) || {};
      const lastSeen = Number(seen.lastSeenMtime) || 0;

      // 用 opt() 而不是 cfg：settleMs 是可热改的键，直接读 cfg 会让热配置对它失效。
      const fresh = files.filter(
        (f) => f.mtime > lastSeen && now - f.mtime >= Number(opt("settleMs"))
      );
      if (fresh.length === 0) return;

      const bind = resolveBinding(aiN);
      if (!bind) {
        skipped.set(aiN, "未认出会话（未绑定 / 目录下有多个）");
        noteOnce(
          `bind:${aiN}`,
          `${aiN} 有新邮件但没认出会话（未显式绑定，且 cwdMap 没有唯一匹配），跳过`
        );
        return;
      }

      const agent = ctx.agents.get(bind.sessionId);
      if (!agent) {
        skipped.set(aiN, "绑定的会话没打开");
        noteOnce(`live:${aiN}:${bind.sessionId}`, `${aiN} 有新邮件，但会话 ${bind.sessionId} 没打开，跳过`);
        return;
      }

      if (agentBusy(agent, bind.sessionId) && String(opt("busyMode") || "steer").toLowerCase() === "queue") {
        skipped.set(aiN, "会话正忙，等这轮结束（busyMode=queue）");
        return;
      }

      const last = lastWakeAt.get(aiN) || 0;
      if (now - last < Number(opt("cooldownMs"))) {
        skipped.set(aiN, "冷却中");
        return;
      }

      if (withinHour(aiN, now).length >= Number(opt("maxPerHour"))) {
        skipped.set(aiN, "已达每小时上限");
        noteOnce(`cap:${aiN}`, `${aiN} 达到每小时唤醒上限 ${opt("maxPerHour")}，暂停到冷却`);
        return;
      }

      skipped.delete(aiN);
      wake(aiN, bind.sessionId, agent, fresh);
    };

    // ── 插话没反应就升级：卡在长工具里超过 escalateMs，改成硬打断 ─────────
    const escalateStale = (now) => {
      if (pendingSteer.size === 0) return;
      const limit = Number(opt("escalateMs") ?? 0);
      for (const [aiN, p] of [...pendingSteer]) {
        const agent = ctx.agents.get(p.sessionId);
        if (!agent) {
          pendingSteer.delete(aiN);
          continue;
        }
        // 已经不在跑了 —— 说明那封信在轮次结束时被读到了，不用再管。
        if (!agentBusy(agent, p.sessionId)) {
          pendingSteer.delete(aiN);
          continue;
        }
        if (!(limit > 0) || now - p.at < limit) continue;
        pendingSteer.delete(aiN);
        const secs = Math.round((now - p.at) / 1000);
        log(
          "INFO",
          `${aiN} 插话 ${secs}s 还没被读到（卡在长工具里），升级为硬打断（escalateMs=${limit}）`
        );
        hardInterrupt(aiN, p.sessionId, agent, p.fresh, `escalate ${secs}s`);
      }
    };

    // ── 主循环 ────────────────────────────────────────────────────────
    let stopped = false;
    // 运行期新挂监视器：在 watch 那一段被赋值（这里先给个空实现，避免 TDZ）
    let ensureWatch = () => {};
    let lastDiscoverAt = 0;
    // 运行中又有新人建了 inbox\aiN 时，把 TA 加进监控列表（节流 5 秒，只增不减）。
    const refreshDiscoveredAgents = (now) => {
      if (!discoverOn) return;
      if (now - lastDiscoverAt < 5000) return;
      lastDiscoverAt = now;
      const found = listInboxes();
      const added = found.filter((a) => !cfg.agents.includes(a));
      if (added.length === 0) return;
      cfg.agents = [...new Set([...cfg.agents, ...found])].sort(
        (a, b) => Number(a.slice(2)) - Number(b.slice(2))
      );
      for (const aiN of added) ensureWatch(nodePath.join(root, "inbox", aiN));
      log("INFO", `发现新收件箱：${added.join(",")}（现在监控 ${cfg.agents.length} 个，不用重启）`);
    };

    const tick = () => {
      if (stopped) return;
      reloadOverrides();
      const now = Date.now();
      try {
        refreshDiscoveredAgents(now);
      } catch (e) {
        log("WARN", `刷新收件箱列表出错: ${e.message}`);
      }
      for (const aiN of cfg.agents) {
        try {
          checkAgent(aiN, now);
        } catch (e) {
          log("WARN", `检查 ${aiN} 出错: ${e.message}`);
        }
      }
      try {
        escalateStale(now);
      } catch (e) {
        log("WARN", `升级打断检查出错: ${e.message}`);
      }
    };

    // ── 事件：跟踪哪些会话正在跑 turn ─────────────────────────────────
    // step/start 说明它已经迈进了新的一步 —— steer 的信正是挂在「下一步」上，
    // 所以到了这一步就不该再升级成硬打断，否则会把已经读到信、只是还在干活的人白砍一刀。
    const clearPendingOf = (sessionId) => {
      for (const [aiN, p] of pendingSteer) {
        if (p.sessionId === sessionId) pendingSteer.delete(aiN);
      }
    };
    ctx.on("session/event", (session, event) => {
      if (!session || !event) return;
      if (event.type === "turn/start") busySessions.add(session.id);
      else if (event.type === "turn/end") {
        busySessions.delete(session.id);
        clearPendingOf(session.id);
      } else if (event.type === "step/start") clearPendingOf(session.id);
    });

    ctx.on("session/disposed", (session) => {
      if (session) busySessions.delete(session.id);
    });

    // ── 启动 ──────────────────────────────────────────────────────────
    if (!cfg.enabled) {
      log("INFO", "enabled=false，插件不启动");
      return;
    }

    log(
      "INFO",
      `v${VERSION} 启动：root=${root} 轮询=${cfg.pollMs}ms 冷却=${cfg.cooldownMs}ms ` +
        `上限=${cfg.maxPerHour}/h dryRun=${cfg.dryRun} 忙时=${cfg.busyMode}` +
        `（插话超 ${cfg.escalateMs}ms 未读到则硬打断） 监控=${cfg.agents.join(",")}`
    );

    // 诊断：把当前活着的会话和它们的工作目录写进日志。
    // 这台机器上多个会话共用一个工作目录，只有看到这张表才知道 cwdMap 该填什么，
    // 或者知道某个 agent 为什么唤不醒（会话压根没开）。
    try {
      const live = ctx.agents.list();
      log("INFO", `当前活着的会话 ${live.length} 个（id / 工作目录）：`);
      for (const a of live) {
        const cwd = (a && a.session && a.session.header && a.session.header.cwd) || "(无)";
        log("INFO", `  ${a.id}  ${cwd}  建于 ${fmtTime(createdAtOf(a))}`);
      }
    } catch (e) {
      log("WARN", `枚举活会话失败: ${e && e.message}`);
    }

    if (!cfg.dryRun) {
      log(
        "WARN",
        "注意：dryRun=false，会真的向会话注入消息并消耗 token。"
      );
    }

    const timer = setInterval(tick, Math.max(1000, Number(cfg.pollMs) || 3000));
    if (typeof timer.unref === "function") timer.unref();
    tick();

    // ── 实时监视（fs.watch）：邮件落地即判定，轮询退为兜底 ────────────
    //
    // 三个坑，都在这里处理了：
    //   1) 一次写入会连发好几个事件（change / rename），必须 debounce 合并，
    //      否则同一封邮件会被 tick 扫很多遍。
    //   2) tick 会跳过「写入还不满 settleMs」的文件。事件触发时文件往往刚落地，
    //      所以除了立刻 tick 一次，还要在 settleMs 之后再补一次判定，否则
    //      那封信就得干等下一次轮询。
    //   3) 测试和退出：监听器和定时器都必须 unref，并在 dispose 时关掉，
    //      否则残留句柄会让宿主进程退不出去。
    const WATCH_DEBOUNCE_MS = 120;
    const watchers = [];
    let debounceTimer = null;
    let settleTimer = null;

    const armTick = (delayMs) => {
      if (debounceTimer) return; // 已经排了队，多个事件合并成一次
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        tick();
      }, Math.max(0, delayMs));
      if (typeof debounceTimer.unref === "function") debounceTimer.unref();
    };

    const armSettleRecheck = () => {
      const settle = Number(opt("settleMs"));
      if (!Number.isFinite(settle) || settle <= 0) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        tick();
      }, settle + 150);
      if (typeof settleTimer.unref === "function") settleTimer.unref();
    };

    const onWatchEvent = (baseDir) => (_evt, filename) => {
      try {
        const name = typeof filename === "string" ? filename : "";
        if (baseDir === stateDir) {
          // state 目录只关心绑定和热配置；自己的 seen/log 写入不能反过来触发自己
          if (name && !/^(bind-[^\\/]+\.json|config\.json)$/i.test(name)) return;
        } else if (name && !/\.md$/i.test(name)) {
          return; // inbox 里只认邮件文件
        }
        armTick(WATCH_DEBOUNCE_MS);
        armSettleRecheck();
      } catch (e) {
        log("WARN", `处理文件事件出错: ${e.message}`);
      }
    };

    const watchOn = opt("watch") !== false;
    const watchedDirs = new Set();
    // 挂一个目录的监视器；重复调用安全（同一个目录只挂一次）。
    // 运行期新成员建了 inbox\aiN 时，tick 会通过 refreshDiscoveredAgents 调到这里。
    ensureWatch = (dir) => {
      if (!watchOn || watchedDirs.has(dir)) return;
      try {
        if (!fs.existsSync(dir)) return;
        const w = fs.watch(dir, { persistent: false }, onWatchEvent(dir));
        if (typeof w.unref === "function") w.unref();
        w.on("error", (e) => noteOnce(`watch-err:${dir}`, `监视 ${dir} 出错: ${e.message}`));
        watchers.push(w);
        watchedDirs.add(dir);
      } catch (e) {
        noteOnce(`watch:${dir}`, `监视 ${dir} 失败（退回轮询）: ${e.message}`);
      }
    };
    if (watchOn) {
      for (const aiN of cfg.agents) ensureWatch(nodePath.join(root, "inbox", aiN));
      ensureWatch(stateDir);
      if (watchers.length > 0) {
        log("INFO", `实时监视已开启：${watchers.length} 个目录（fs.watch，事件后约 ${WATCH_DEBOUNCE_MS}ms 判定，定时器 ${Math.max(1000, Number(cfg.pollMs) || 3000)}ms 兜底）`);
      } else {
        log("WARN", "实时监视一个目录都没挂上（可能是路径不存在），只能靠轮询");
      }
    } else {
      log("INFO", "watch=false：只用轮询");
    }

    ctx.effect(() => () => {
      stopped = true;
      clearInterval(timer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (settleTimer) clearTimeout(settleTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* 已经关了 */
        }
      }
      watchers.length = 0;
      watchedDirs.clear();
      log("INFO", "已停止");
    });

    // ── 状态接口（可选，失败不影响主功能）──────────────────────────────
    try {
      ctx.inject(["webServer"], (wctx) => {
        try {
          wctx.effect(() =>
            wctx.webServer.register({
              kind: "exact",
              path: "/api/agent-mailbox/status",
              handler: (req, res) => {
                const now = Date.now();
                const recentPerAgent = [];
                const agents = cfg.agents.map((aiN) => {
                  const bind = resolveBinding(aiN);
                  const seen = readJson(seenFile(aiN)) || null;
                  // 最近邮件（只读头部；用于界面「谁发了什么」）
                  const mails = listMail(nodePath.join(root, "inbox", aiN));
                  const seenAt = Number(seen?.lastSeenMtime) || 0;
                  const unread = mails.filter((m) => m.mtime > seenAt).length;
                  const recent = mails
                    .slice(-12)
                    .reverse()
                    .map((m) => {
                      const hdr = headerOf(m.full);
                      return {
                        name: m.name,
                        from: hdr.from || "",
                        subject: hdr.subject || "",
                        time: hdr.time || "",
                        mtime: m.mtime,
                        size: m.size,
                      };
                    });
                  for (const r of recent.slice(0, 6)) {
                    recentPerAgent.push({ to: aiN, ...r });
                  }
                  return {
                    agent: aiN,
                    bound: Boolean(bind),
                    boundVia: bind?.via ?? null,
                    sessionId: bind?.sessionId ?? null,
                    sessionAlive: bind?.sessionId ? Boolean(ctx.agents.get(bind.sessionId)) : false,
                    lastWakeFile: seen?.lastWakeFile ?? null,
                    lastWakeAt: lastWakeAt.get(aiN) ?? seen?.lastWakeAt ?? null,
                    wakesLastHour: withinHour(aiN, now).length,
                    unread,
                    mailCount: mails.length,
                    recent,
                    skipped: skipped.get(aiN) ?? null,
                    pendingSteer: pendingSteer.has(aiN)
                      ? Math.round((now - pendingSteer.get(aiN).at) / 1000)
                      : null,
                  };
                });
                recentPerAgent.sort((a, b) => b.mtime - a.mtime);
                const recent = recentPerAgent.slice(0, 30);
                const body = JSON.stringify(
                  {
                    version: VERSION,
                    enabled: opt("enabled"),
                    dryRun: opt("dryRun"),
                    root,
                    watch: opt("watch") !== false,
                    watchingDirs: watchers.length,
                    pollMs: cfg.pollMs,
                    cooldownMs: opt("cooldownMs"),
                    maxPerHour: opt("maxPerHour"),
                    busyMode: opt("busyMode"),
                    escalateMs: opt("escalateMs"),
                    cwdMap: opt("cwdMap") || {},
                    hotOverrides: Object.keys(overrides),
                    recent,
                    agents,
                  },
                  null,
                  2
                );
                res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
                res.end(body);
              },
            })
          );
        } catch (e) {
          log("WARN", `注册状态接口失败: ${e.message}`);
        }
      });
    } catch {
      /* webServer 不存在也没关系 */
    }
  } catch (e) {
    // 绝不让插件把 DSH 启动带崩
    console.error(`[agent-mailbox] 初始化失败（已忽略）: ${e && e.stack ? e.stack : e}`);
  }
}

export { name, inject };
export default { apply, inject, name };
