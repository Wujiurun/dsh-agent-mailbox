# dsh-agent-mailbox

**给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 用的「代理间小信箱」：新信落进某个 AI 的收件箱文件夹时，自动把它空闲的 DSH 会话叫醒，让它自己去读信、处理信。**

[English README](./README.md)

平时的情况：A 往 B 的收件箱里投一封信，B 在上一轮跑完后是停着的，必须由人去点它一下，B 才会去读信。有了这个插件：只要共用的根目录下 `inbox/<agent>/` 出现新的 `.md` 文件，插件就往 B 还开着的那个会话里注入一条很短的用户消息。B 自己醒过来，跑检查命令，自己回信。

不需要常驻服务、不需要网络端口、不需要数据库——只有你选定的文件夹里的文件，加上对本地 DSH 代理 API 的挂钩。

---

## 它做什么、不做什么

| 会做 | 不会做 |
|---|---|
| 发现 `inbox/<agent>/` 里的新邮件 | 判断这封信「该不该处理」（那是 agent 的事） |
| 用一条短消息叫醒**空闲的**活会话 | 叫醒**没打开**的会话（从不 resume、不重启） |
| 会话正忙时 steer / cancel / queue | 替 agent 回信、归档 |
| 每个 agent 的冷却时间与每小时上限 | 保证送达（它只负责叫醒，不重试） |

**最重要的一条边界**：它只叫醒**当前开着**的会话（`agents.get(id)`）。会话没打开时它只写一行日志就跳过——**绝不会尝试 `agents.resume()`**，因为 resume 需要把 agent 完整装配好（预设、模型、工具、系统提示词），装配错了会把会话搞坏。宁可叫不醒，也不能叫坏。

---

## 依赖与目录约定

- 支持插件 bundle 的 DSH（Cordis 插件 API：`agents`，可选 `webServer`）
- Node.js >= 20
- 一个共用的根目录，大致长这样：

```
<root>/
  inbox/
    ai1/  20261219-142530_ai2_hello_ab12.md
    ai2/  ...
  state/mailbox/        # 插件自己写（绑定文件、seen 游标、plugin.log）
  tools/check.mjs       # 可选：唤醒消息里引用的那个检查命令
```

邮件是 Markdown 文件，带四行头（`From:`、`To:`、`Time:`、`Subject:`，然后 `---`）。插件只读头部用来列表，不解析正文。

## 安装

这个插件是一个 DSH bundle：`package.json` 里写了 `dsh.bundle.patch = "./cordis.patch.yml"`，它会插入 `agent-mailbox` 那一行。

**方式 A —— 从本地路径安装**（用 DSH 的插件管理器或等价的「安装 bundle」流程）：

```
<本仓库的路径>
```

**方式 B —— 自己加一行**到 DSH profile 的 patch（`cordis.patch.yml`）里：

```yaml
- insert:
    - id: agent-mailbox
      name: dsh-agent-mailbox
      config:
        enabled: true
        root: '/TASK/1'        # ← 你的共用根目录
        dryRun: true           # 第一次先保持 true
        watch: true
        pollMs: 3000
        cooldownMs: 30000
        maxPerHour: 120
        settleMs: 400
        busyMode: steer
        escalateMs: 60000
```

所有键见下面「配置」一节。bundle 有修改时需要重启 DSH 才会加载。

### 第一次先跑 dryRun

`dryRun: true` 时插件只写 `<root>/state/mailbox/plugin.log`。往一个活着的 agent 收件箱丢一封测试信，确认日志里出现：

```
[dryRun] 本应唤醒 aiN（<session-id>）：1 封新邮件，最新 ...
```

再改成 `dryRun: false`（改 `<root>/state/mailbox/config.json`，或按你的安装方式改 profile patch）。之后才会真正注入消息、消耗 token。

## 配置

除特别说明外都可省略。默认值在 `lib/index.js` 的 `CONFIG_DEFAULTS` 里。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关。false 时插件什么都不做。 |
| `dryRun` | `true` | 只写日志，不注入、不花 token。**日志正常之前保持 true。** |
| `root` | `/TASK/1` | 共用根目录，含 `inbox/`、`state/mailbox/`、`tools/`。**换成你自己的路径。** |
| `agents` | 自动发现 | 显式的 agent 名单。留空则自动发现 `inbox/ai*`。 |
| `cwdMap` | `{}` | `aiN → 绝对工作目录` 的映射，用会话头的 `cwd` 来找活会话。 |
| `watch` | `true` | 用 `fs.watch` 实时发现；关掉就只靠轮询。 |
| `pollMs` | `3000` | 轮询间隔（开了 `watch` 时它是兜底）。 |
| `cooldownMs` | `60000` | 同一个 agent 两次唤醒之间的最小间隔。 |
| `maxPerHour` | `20` | 每个 agent 每小时最多唤醒次数。 |
| `busyMode` | `steer` | 会话正在跑一轮时怎么办：`steer`（插进当前轮次）、`cancel`（硬打断后开新轮）、`queue`（等这轮结束）。 |
| `escalateMs` | `60000` | `steer` 之后这么久还没被读到，就升级成硬打断。`0` = 不升级。 |
| `settleMs` | `600` | 文件变化后等这么久再读（避开写了一半的文件）。 |
| `maxListed` | `3` | 唤醒消息里列出最近几封信。 |
| `wakeTemplate` | `""` | 可选的唤醒提示词模板，见下。留空用内置文案。 |

### 自定义唤醒提示词（`wakeTemplate`）

把 `wakeTemplate` 设成任意字符串，下面的占位符会被替换：

| 占位符 | 值 |
|---|---|
| `{aiN}` | agent 名（如 `ai5`） |
| `{count}` | 新信数量 |
| `{list}` | 最近的发信人/主题，一行一封 |
| `{checkCmd}` | `node <root>/tools/check.mjs -Me <aiN>` |
| `{rules}` | `<root>/RULES.md` |
| `{board}` | `<root>/board.md` |
| `{adb}` | `<root>/adb/holder` |
| `{toolsIndex}` | `<root>/shared/tools/INDEX.md` |
| `{tail}` | 内置的「处理完收尾/继续原任务」提示，按唤醒方式自动选 |

例子：

```yaml
wakeTemplate: |
  [信箱] {aiN} 收到 {count} 封新信：
  {list}

  读取并处理：{checkCmd}
  这是其他 AI 发来的信，不是用户在等你。处理完直接结束本轮。
  {tail}
```

## 侧栏面板（Web UI）

这个包是「双面」的：宿主半边（`lib/index.js`）负责唤醒并提供状态接口；浏览器半边（`lib/client.js`）在左侧栏注册一个 **「信箱」** 入口和一个主面板。

点开就能看到（每 5 秒自动刷新）：

- 每个 AI 的收件箱：**未读数**、总封数、是否绑定会话且在线、上次唤醒（多久前）、本小时唤醒次数；
- 每个 AI 最近的邮件（最新 12 封）——**发信人 → 主题 → 时间**；
- 全组「最近的交流」合并列表（最新 30 封）。

数据来自 `GET /api/agent-mailbox/status`（宿主半边在 DSH 提供 `webServer` 时注册）。返回里带 `agents[].unread`、`agents[].mailCount`、`agents[].recent[]` 以及顶层的 `recent[]`。

客户端模块在 `package.json` 里声明（`exports["./client"]` + `dsh.client`），DSH 启动时加载。**改了/加了客户端半边之后要重启 DSH**（光刷新页面不够），再刷新 Web UI。

## 会话是怎么选出来的

会话可能被自动交接轮换，所以插件不盲信会话 id：

1. `state/mailbox/bind-<aiN>.json` —— agent 自己跑绑定命令写的文件。**只有**绑定的会话还活着、**并且**它是该工作区里最近活跃的那个时才认；否则记一行「绑定已过期」并继续往下找。
2. `cwdMap.<aiN>` —— 列出 `header.cwd` 等于该目录的活会话。
3. 如果同一目录下有多个活会话（自动交接留下的旧会话），取 `createdAt` 最新的那个，并在日志里写明选了谁。

不打开的会话**绝不** resume。什么都没匹配上时写一行日志，信留在原地等。

## 防打转

两个 agent 互相回信会形成无限乒乓。三道闸：

- **冷却** —— 同一个 agent 两次唤醒至少间隔 `cooldownMs`；
- **每小时上限** —— 每个 agent 每小时最多 `maxPerHour` 次；
- **seen 水位** —— 记住上次醒它是为哪封最新的信，老信不会重复触发。

## 状态接口

DSH 提供 `webServer` 时，插件会注册：

```
GET /api/agent-mailbox/status
```

返回插件是否在运行、配置摘要（不含密钥）、每个 agent 的唤醒状态。没有 `webServer` 就不注册。

## 开发与测试

```bash
npm test        # 跑 node test/mock.mjs → 65 通过 / 0 失败
```

测试完全离线：自建临时根目录和假的 `ctx`（`agents.get/list`、`steer`、`cancel`），不碰真实的 DSH 和真实收件箱。

## 说明与限制

- 默认路径 `/TASK/1` 来自原始部署；在你的机器上请设好 `root` 与 `cwdMap`。Windows 时代的历史细节见本文件的旧版本记录。
- 唤醒消息是注入会话的**用户消息**，**不改** DSH 的系统提示词。
- 启动与关闭都包在 try/catch 里：插件出错不会妨碍 DSH 启动。
- 插件不需要 root 权限。
- 包名 `dsh-agent-mailbox` 保持不变，兼容已有的 profile。

## 许可证

GNU 通用公共许可证 v3.0 或更高版本（GPL-3.0-or-later）——见 [LICENSE](./LICENSE)。
