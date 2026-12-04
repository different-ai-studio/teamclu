#!/usr/bin/env python3
"""Render the daily TeamClu R&D progress card as HTML.

Usage: render.py OUT.html [YYYY-MM-DD]

Reads issues and PRs with `gh` (repo from GH_REPO / the current checkout) and
release tags with `git`, so run it inside a checkout that has its tags. All
dates are Asia/Shanghai; the week starts on Monday. Screenshot the HTML at a
390px-wide viewport (see .github/workflows/daily-report.yml).
"""
import json, re, collections, datetime, html, sys, os, subprocess

TZ = datetime.timezone(datetime.timedelta(hours=8))
OUT = sys.argv[1]
TODAY = (datetime.date.fromisoformat(sys.argv[2]) if len(sys.argv) > 2
         else datetime.datetime.now(TZ).date())
WEEK = TODAY - datetime.timedelta(days=TODAY.weekday())          # Monday
W = WEEK.isoformat()
DAY_N = TODAY.weekday() + 1
SINCE = (WEEK - datetime.timedelta(weeks=6)).isoformat()

def local(ts):
    """GitHub UTC timestamp -> Asia/Shanghai 'YYYY-MM-DDTHH:MM:SS' (compares with plain dates)."""
    if not ts:
        return ts
    t = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(TZ)
    return t.strftime("%Y-%m-%dT%H:%M:%S")

def gh(*args):
    rows = json.loads(subprocess.check_output(["gh", *args], text=True))
    for r in rows:
        for k in ("createdAt", "closedAt", "mergedAt"):
            if k in r:
                r[k] = local(r[k])
    return rows

O = gh("issue", "list", "--state", "open", "--limit", "1000",
       "--json", "number,title,createdAt,assignees,labels")
I = gh("issue", "list", "--state", "all", "--limit", "1000", "--search", f"updated:>={W}",
       "--json", "number,title,state,createdAt,closedAt,stateReason")
P = gh("pr", "list", "--state", "merged", "--limit", "2000", "--search", f"merged:>={SINCE}",
       "--json", "number,title,author,createdAt,mergedAt")
P += gh("pr", "list", "--state", "open", "--limit", "500",
        "--json", "number,author,createdAt,isDraft")
for p in P:
    p.setdefault("mergedAt", None)
    p["state"] = "MERGED" if p["mergedAt"] else "OPEN"
    p.setdefault("isDraft", False)
M = [p for p in P if p["mergedAt"] and p["mergedAt"] >= W]
TAGS = [dict(zip(("name", "date"), l.split())) for l in subprocess.check_output(
    ["git", "for-each-ref", "--sort=-creatordate", "--count=60",
     "--format=%(refname:short) %(creatordate:short)", "refs/tags"], text=True).splitlines() if l.strip()]

PEOPLE = [("BetaYao", "Matt"), ("bertrand319", "伟淦"), ("jamesDeng", "邓伟"), ("WaterRRabbit", "海港")]
NAME = dict(PEOPLE)

def ptype(t):
    m = re.match(r"(\w+)[(:!]", t)
    t = m.group(1) if m else ""
    return "feat" if t == "feat" else "fix" if t == "fix" else "other"

def is_bug(i):
    return any(l["name"] == "bug" for l in i["labels"]) or "Bug" in i["title"] or "缺陷" in i["title"]

rows = []
for login, name in PEOPLE:
    mine = [p for p in M if p["author"]["login"] == login]
    c = collections.Counter(ptype(p["title"]) for p in mine)
    oi = [i for i in O if any(a["login"] == login for a in i["assignees"])]
    rows.append(dict(name=name, feat=c["feat"], fix=c["fix"], other=c["other"], merged=len(mine),
                     open=len(oi), bugs=sum(map(is_bug, oi)), old=sum(i["createdAt"] < W for i in oi)))
bots = [p for p in M if p["author"]["login"] not in NAME]
if bots:
    rows.append(dict(name="机器人", feat=0, fix=0, other=len(bots), merged=len(bots), open=0, bugs=0, old=0, muted=True))
rows.sort(key=lambda r: (r.get("muted", False), -r["merged"]))
maxm = max(r["merged"] for r in rows) or 1

# weekly merged trend (last 6 weeks, current week partial)
weeks = []
for k in range(5, -1, -1):
    s = WEEK - datetime.timedelta(weeks=k); e = s + datetime.timedelta(7)
    weeks.append((s, len([p for p in P if p.get("mergedAt") and s.isoformat() <= p["mergedAt"] < e.isoformat()])))
last_week = weeks[-2][1]
# same point last week: merged in [W-7, TODAY-7]
same_pt = len([p for p in P if p.get("mergedAt") and (WEEK - datetime.timedelta(7)).isoformat() <= p["mergedAt"] < (TODAY - datetime.timedelta(6)).isoformat()])

closed_wk = [i for i in I if i["state"] == "CLOSED" and i["closedAt"] and i["closedAt"] >= W and i.get("stateReason") == "COMPLETED"]
opened_wk = [i for i in I if i["createdAt"] >= W]
open_prs = [p for p in P if p["state"] == "OPEN" and not p["isDraft"]]
stale_prs = [p for p in open_prs if p["createdAt"] < (TODAY - datetime.timedelta(7)).isoformat()]
unassigned = [i for i in O if not i["assignees"]]
triage = [i for i in O if any(l["name"] == "triage" for l in i["labels"])]
open_bugs = [i for i in O if is_bug(i)]
stale_issues = [i for i in O if i["createdAt"] < (TODAY - datetime.timedelta(30)).isoformat()]

betas = [t for t in TAGS if "-beta." in t["name"]]
ios = [t for t in TAGS if t["name"].startswith("ios-v")]
betas_wk = [t for t in betas if t["date"] >= W]
latest = betas[0]
days_since = (TODAY - datetime.date.fromisoformat(latest["date"])).days

def bar(r):
    w = lambda n: f"{n / maxm * 100:.1f}%"
    segs = "".join(f'<i class="{k}" style="width:{w(r[k])}"></i>' for k in ("feat", "fix", "other") if r[k])
    return f'<div class="bar">{segs}</div>'

def row(r):
    tag = f'<span class="old">遗 {r["old"]}</span>' if r["old"] else ""
    load = (f'<b>{r["open"]}</b> 待办' + (f' · <em>{r["bugs"]} bug</em>' if r["bugs"] else "")) if r["open"] else '<span class="dim">无待办</span>'
    cls = "row muted" if r.get("muted") else "row"
    return f'''<div class="{cls}"><div class="who">{html.escape(r["name"])} {tag}</div>{bar(r)}
<div class="num"><span class="big {"g" if r["merged"] else "z"}">{r["merged"]}</span><small>{load}</small></div></div>'''

spark_max = max(n for _, n in weeks) or 1
spark = "".join(
    f'<div class="sb{" cur" if i == len(weeks) - 1 else ""}"><div style="height:{max(2, n / spark_max * 34):.0f}px"></div><span>{n}</span><label>{s.month}/{s.day}</label></div>'
    for i, (s, n) in enumerate(weeks))

delta = len(M) - same_pt
delta_s = f'{"+" if delta >= 0 else ""}{delta}'

def stat(n, label, sub, warn=False):
    return f'<div class="st"><b class="{"warn" if warn else ""}">{n}</b><span>{label}</span><small>{sub}</small></div>'

page = f'''<!DOCTYPE html><html lang="zh"><meta charset="utf-8"><style>
*{{box-sizing:border-box;margin:0;padding:0}}
body{{background:#141414;color:#ececec;font:14px/1.35 "PingFang SC","Noto Sans CJK SC","Noto Sans SC","Helvetica Neue",sans-serif;width:390px;padding:22px 20px 18px}}
.top{{display:flex;justify-content:space-between;font-size:11px;letter-spacing:.28em;color:#8a8a8a}}
.top .d{{color:#3ecf8e;letter-spacing:.08em;font-weight:600}}
h1{{font-size:21px;font-weight:600;margin-top:8px}}
.sub{{font-size:11.5px;color:#8a8a8a;margin-top:3px}}
.hero{{display:flex;align-items:flex-end;justify-content:space-between;margin-top:10px}}
.hero .n{{font-size:68px;font-weight:700;line-height:.95;letter-spacing:-2px}}
.hero .n small{{font-size:13px;font-weight:500;letter-spacing:0;color:#8a8a8a;margin-left:6px}}
.kp{{display:flex;gap:16px;text-align:right}}
.kp b{{display:block;font-size:21px;font-weight:600}}
.kp span{{font-size:10.5px;color:#8a8a8a}}
.spark{{display:flex;gap:6px;height:58px;margin:16px 0 4px;align-items:flex-end}}
.sb{{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;position:relative;padding-bottom:13px}}
.sb div{{background:#2c3a33;border-radius:2px;min-height:2px}}
.sb.cur div{{background:#3ecf8e}}
.sb span{{position:absolute;left:0;right:0;text-align:center;font-size:9.5px;color:#8a8a8a;top:-2px}}
.sb.cur span{{color:#3ecf8e}}
.sb label{{position:absolute;bottom:0;left:0;right:0;text-align:center;font-size:9px;color:#666}}
.note{{display:flex;justify-content:space-between;font-size:11px;color:#8a8a8a}}
.sec{{margin-top:18px;display:flex;align-items:baseline;gap:10px}}
.sec h2{{font-size:15px;font-weight:600;letter-spacing:.12em}}
.sec span{{font-size:10.5px;color:#777}}
.lg{{font-size:10.5px;color:#9a9a9a;margin:6px 0 4px;display:flex;gap:10px}}
.lg i{{display:inline-block;width:8px;height:8px;margin-right:4px;vertical-align:-0px}}
.row{{display:grid;grid-template-columns:82px 1fr 92px;align-items:center;gap:10px;padding:9px 0;border-top:1px solid #222}}
.row.muted{{opacity:.55}}
.who{{font-size:15px;font-weight:600;white-space:nowrap}}
.old{{font-size:11.5px;color:#f0b429;font-weight:600;margin-left:2px}}
.bar{{display:flex;height:11px;gap:1px}}
.bar i{{display:block;height:100%}}
i.feat{{background:#3ecf8e}} i.fix{{background:#3b6fd8}} i.other{{background:#9aa0a6}}
.num{{text-align:right}}
.big{{font-size:20px;font-weight:700}} .big.g{{color:#3ecf8e}} .big.z{{color:#555}}
.num small{{display:block;font-size:10px;color:#8a8a8a;margin-top:-1px}}
.num small b{{color:#cfcfcf;font-weight:600}} .num small em{{font-style:normal;color:#f0b429}}
.dim{{color:#555}}
.grid{{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding-top:9px;border-top:1px solid #222;margin-top:6px}}
.st b{{display:block;font-size:24px;font-weight:600}} .st b.warn{{color:#f0b429}}
.st span{{display:block;font-size:11.5px;font-weight:600;margin-top:1px}}
.st small{{display:block;font-size:9.5px;color:#777}}
.foot{{margin-top:16px;padding-top:9px;border-top:1px solid #222;font-size:9.5px;color:#666;line-height:1.6}}
</style><body>
<div class="top"><span>TEAMCLU</span><span class="d">{TODAY:%m-%d}</span></div>
<h1>本周研发进展</h1>
<div class="sub">{WEEK.month}月{WEEK.day}日 – {(WEEK + datetime.timedelta(6)).month}月{(WEEK + datetime.timedelta(6)).day}日 · 第 {DAY_N}/7 天</div>
<div class="hero"><div class="n">{len(M)}<small>合并 PR</small></div>
<div class="kp"><div><b>{delta_s}</b><span>比上周同期</span></div><div><b>{len(closed_wk)}</b><span>关闭 issue</span></div><div><b>{len(opened_wk)}</b><span>新建 issue</span></div></div></div>
<div class="spark">{spark}</div>
<div class="note"><span>近 6 周每周合并 PR</span><span>上周全周 {last_week}</span></div>

<div class="sec"><h2>研 发</h2><span>柱长 = 本周合并 PR · 右侧为手上待办</span></div>
<div class="lg"><span><i class="feat" style="background:#3ecf8e"></i>新功能</span><span><i style="background:#3b6fd8"></i>修复</span><span><i style="background:#9aa0a6"></i>其他</span><span style="color:#f0b429">遗 = 上周前留下的 issue</span></div>
{"".join(row(r) for r in rows)}

<div class="sec"><h2>Issue</h2><span>全部 open</span></div>
<div class="grid">{stat(len(O), "待处理", "Open")}{stat(len(open_bugs), "bug", "Open bug", bool(open_bugs))}{stat(len(unassigned), "待指派", "No assignee", bool(unassigned))}{stat(len(stale_issues), "超 30 天", "Stale")}</div>

<div class="sec"><h2>PR 与发版</h2></div>
<div class="grid">{stat(len(open_prs), "待合并", "Open PR")}{stat(len(stale_prs), "挂超 7 天", "Stale PR", bool(stale_prs))}{stat(len(betas_wk), "本周 beta", latest["name"].replace("v0.4.1-", ""))}{stat(days_since, "天未发版", "上次 " + latest["date"][5:], days_since >= 4)}</div>

<div class="foot">数据来自 GitHub different-ai-studio/teamclu，每天 09:00 生成，日期按北京时间。<br>
PR 按标题前缀分类：feat = 新功能，fix = 修复，其余为其他。「遗」与待办只算指派给本人的 open issue。<br>
iOS 最新 {ios[0]["name"] if ios else "—"}（{ios[0]["date"][5:] if ios else ""}）。</div>
</body></html>'''
with open(OUT, "w") as f:
    f.write(page)
print(OUT)
