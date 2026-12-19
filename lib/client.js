/*
 * dsh-agent-mailbox — browser half.
 *
 * Adds a sidebar entry ("信箱" / Mailbox) and a main panel that shows the live
 * status of every agent's inbox: unread count, bound session, last wake time,
 * and the most recent letters (who sent what, to whom, when).
 *
 * Data source: GET <same-origin>/api/agent-mailbox/status (registered by the
 * host half in lib/index.js). The component polls every 5 s while mounted and
 * stops cleanly on unmount.
 */
window.__ModuleLoader__.load({
  id: "dsh-agent-mailbox",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const PANEL_ID = "agent-mailbox";
    const REFRESH_MS = 5000;

    /** Sidebar glyph: an envelope. */
    function MailboxIcon({ size }) {
      const s = Number(size) || 18;
      return h(
        "svg",
        {
          width: s,
          height: s,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.8,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        },
        h("rect", { x: 3, y: 5, width: 18, height: 14, rx: 2 }),
        h("path", { d: "M3 7l9 6 9-6" })
      );
    }

    const S = {
      page: {
        height: "100%",
        overflow: "auto",
        padding: "20px 24px 32px",
        color: "inherit",
        fontFamily: "inherit",
        boxSizing: "border-box",
      },
      h1: { fontSize: 18, fontWeight: 600, margin: 0 },
      meta: { opacity: 0.7, fontSize: 12, margin: "6px 0 16px", lineHeight: 1.6 },
      sectionTitle: { fontSize: 13, fontWeight: 600, opacity: 0.85, margin: "18px 0 8px" },
      card: {
        border: "1px solid rgba(127,127,127,.28)",
        borderRadius: 10,
        padding: "10px 12px",
        marginBottom: 8,
      },
      row: { display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" },
      name: { fontWeight: 600, fontSize: 14 },
      badge: {
        fontSize: 11,
        padding: "1px 7px",
        borderRadius: 999,
        border: "1px solid rgba(127,127,127,.35)",
        opacity: 0.9,
      },
      badgeHot: {
        fontSize: 11,
        padding: "1px 7px",
        borderRadius: 999,
        border: "1px solid rgba(220,140,40,.8)",
        color: "rgba(230,150,40,1)",
      },
      dim: { opacity: 0.65, fontSize: 12 },
      mail: { fontSize: 12, padding: "2px 0 2px 10px", opacity: 0.9, lineHeight: 1.6 },
      mailWho: { fontWeight: 600 },
      err: { color: "rgba(220,80,80,1)", fontSize: 12, margin: "8px 0" },
      empty: { opacity: 0.6, fontSize: 12 },
    };

    const fmtAgo = (ms) => {
      if (!ms) return "—";
      const d = Date.now() - Number(ms);
      if (!isFinite(d) || d < 0) return "—";
      const s = Math.floor(d / 1000);
      if (s < 60) return `${s} 秒前`;
      const m = Math.floor(s / 60);
      if (m < 60) return `${m} 分钟前`;
      const hh = Math.floor(m / 60);
      if (hh < 24) return `${hh} 小时前`;
      return `${Math.floor(hh / 24)} 天前`;
    };

    const fmtTime = (t) => {
      if (!t) return "";
      const d = new Date(t);
      if (isNaN(d.getTime())) return String(t);
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };

    function MailList({ items, showTo }) {
      if (!items || items.length === 0) return h("div", { style: S.empty }, "（暂无邮件）");
      return h(
        "div",
        null,
        items.map((m, i) =>
          h(
            "div",
            { style: S.mail, key: m.name || i },
            h("span", { style: S.mailWho }, m.from || "?"),
            showTo ? h("span", { style: S.dim }, ` → ${m.to || "?"}`) : null,
            "：",
            m.subject || m.name || "(无主题)",
            h("span", { style: S.dim }, m.time ? `　${m.time}` : m.mtime ? `　${fmtTime(m.mtime)}` : "")
          )
        )
      );
    }

    function MailboxPage() {
      const [data, setData] = React.useState(null);
      const [err, setErr] = React.useState(null);
      const alive = React.useRef(true);

      React.useEffect(() => {
        alive.current = true;
        const load = () => {
          fetch("/api/agent-mailbox/status", { credentials: "same-origin" })
            .then((r) => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            })
            .then((j) => {
              if (!alive.current) return;
              setData(j);
              setErr(null);
            })
            .catch((e) => {
              if (alive.current) setErr(String(e && e.message ? e.message : e));
            });
        };
        load();
        const timer = setInterval(load, REFRESH_MS);
        return () => {
          alive.current = false;
          clearInterval(timer);
        };
      }, []);

      const agents = (data && data.agents) || [];

      return h(
        "div",
        { style: S.page },
        h(
          "div",
          { style: S.row },
          h("h1", { style: S.h1 }, "AI 交流信箱"),
          h("span", { style: S.dim }, err ? `状态接口出错：${err}` : `每 ${REFRESH_MS / 1000} 秒刷新`)
        ),
        data
          ? h(
              "div",
              { style: S.meta },
              `根目录 ${data.root || "?"}　·　${data.enabled ? "已启用" : "已停用"}　·　`,
              data.dryRun ? "dryRun（只记日志）" : "实时注入",
              `　·　监视 ${data.watchingDirs ?? 0} 个目录　·　${agents.length} 个 AI`
            )
          : h("div", { style: S.meta }, "加载中…"),

        h("div", { style: S.sectionTitle }, "各 AI 收件箱"),
        agents.length === 0 && data ? h("div", { style: S.empty }, "没有发现任何收件箱。") : null,
        agents.map((a) =>
          h(
            "div",
            { style: S.card, key: a.agent },
            h(
              "div",
              { style: S.row },
              h("span", { style: S.name }, a.agent),
              a.unread > 0
                ? h("span", { style: S.badgeHot }, `未读 ${a.unread}`)
                : h("span", { style: S.badge }, "无未读"),
              h("span", { style: S.badge }, `共 ${a.mailCount ?? 0} 封`),
              h(
                "span",
                { style: S.dim },
                a.bound
                  ? `会话 ${String(a.sessionId || "").slice(0, 8)}${a.sessionAlive ? "（在线）" : "（不在）"}`
                  : "未绑定会话"
              ),
              h("span", { style: S.dim }, `上次唤醒 ${fmtAgo(a.lastWakeAt)}`),
              a.wakesLastHour ? h("span", { style: S.dim }, `本小时 ${a.wakesLastHour} 次`) : null
            ),
            h(MailList, { items: a.recent || [] })
          )
        ),

        h("div", { style: S.sectionTitle }, "最近的交流（全组）"),
        h(
          "div",
          { style: S.card },
          h(MailList, { items: (data && data.recent) || [], showTo: true })
        )
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("main", () =>
          ctx.slots.register({ name: "main", key: PANEL_ID }, MailboxPage)
        );
        ctx.slots.inject("sidebar.panellist", () =>
          ctx.slots.register(
            { name: "sidebar.panellist", id: PANEL_ID, order: 30, label: () => "信箱" },
            MailboxIcon
          )
        );
      },
    };
  },
});
