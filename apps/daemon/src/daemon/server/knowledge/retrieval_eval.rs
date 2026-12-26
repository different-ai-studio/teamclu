//! Does the search an agent calls find the page that answers a question?
//!
//! `kb-maintainer eval` checks that a compiled page exists and says the right
//! thing. This checks the step before it: the question, typed as a person would
//! ask it, goes through the real `search`. The questions are the maintainer's
//! own (`eval-20.json`) plus rephrased ones; the vault below also holds pages
//! that share their words without answering them.
//!
//! It is a small hand-written vault, so it guards against regressions. It does
//! not predict the hit rate on a real team's vault.

use std::path::Path;

use serde_json::{json, Value};

use super::search::search;

const QUESTIONS: &str =
    include_str!("../../../../../../scripts/kb-maintainer/fixtures/eval-20.json");

/// Path under `wiki/`, and the page.
const PAGES: &[(&str, &str)] = &[
    ("index.md", "# LLM Wiki\n\n- [[pages/请假|请假]] — 请假、病假、年假与销假\n- [[pages/考勤|考勤]] — 打卡与补卡\n- [[pages/工作时间|工作时间]] — 上下班、午休、加班\n- [[pages/报销|报销]] — 发票与差旅\n- [[pages/入职|入职]] — 入职材料与试用期\n- [[pages/保密|保密]] — 客户资料与保密义务\n- [[pages/会议|会议]] — 周会与会议纪要\n- [[pages/FAQ-远程|远程办公]] — 远程办公规则\n"),
    ("pages/请假.md", "# 请假\n\n员工请假需提前三天提交申请，由直属主管审批。\n\n## 年假\n\n年假按自然年计算，在系统里提交申请即可，未休完的可以顺延一个季度。\n\n## 病假\n\n病假需提供医院证明。\n\n## 销假\n\n销假在返岗当天完成。\n"),
    ("pages/考勤.md", "# 考勤\n\n工作日需打卡两次，上班与下班各一次。\n\n## 补卡\n\n忘记打卡的，次日中午前提交补卡申请。\n"),
    ("pages/工作时间.md", "# 工作时间\n\n标准工作时间为 09:30 至 18:30。\n\n## 午休\n\n午休时间为 12:00-13:30。\n\n## 加班\n\n加班需直属主管批准。\n"),
    ("pages/报销.md", "# 报销\n\n报销发票需在费用发生后 30 天内提交。\n\n## 差旅\n\n差旅住宿上限为 500 元/晚，机票按经济舱报销。\n"),
    ("pages/入职.md", "# 入职\n\n入职第一天签署劳动合同与保密协议，并领取电脑和门禁卡。\n\n## 试用期\n\n试用期为三个月。\n"),
    ("pages/保密.md", "# 保密\n\n客户资料不得发到个人邮箱，也不得存入个人网盘。\n\n## 离职后\n\n离职后保密义务持续两年。\n"),
    ("pages/会议.md", "# 会议\n\n周会每周一上午召开。\n\n## 会议纪要\n\n会议纪要需在会后 24 小时内发出。\n"),
    ("pages/岗位-工程师.md", "# 岗位：工程师\n\n负责产品开发与维护。\n\n## 值班职责\n\n轮值响应线上故障，并在当天写复盘。\n"),
    ("pages/术语-OKR.md", "# 术语：OKR\n\nOKR 指目标与关键结果，每季度制定一次，与绩效考核分开。\n"),
    ("pages/FAQ-远程.md", "# 远程办公\n\n## 能否长期远程\n\n长期远程办公需书面批准。\n\n## 远程期间如何打卡\n\n远程办公期间保持在线状态即可，不需要到公司打卡。\n"),
    // Same words, other subject.
    ("pages/访客.md", "# 访客\n\n访客需提前一天登记，由接待员工到前台领取访客证，当天归还。\n"),
    ("pages/办公用品.md", "# 办公用品\n\n员工在系统里提交申请，行政每周五统一发放，领取需要登记。\n"),
    ("pages/采购.md", "# 采购\n\n采购申请需要主管批准，合同由法务审核，供应商发票交财务。\n"),
    ("pages/电脑维修.md", "# 电脑维修\n\n电脑故障提交工单，工作日当天响应，维修期间可以借用备用机。\n"),
    ("pages/团建.md", "# 团建\n\n团建每季度一次，费用上限为每人 300 元，在活动后提交发票。\n"),
    ("pages/发布流程.md", "# 发布流程\n\nv1.2 起通过 release-pipeline 发布，发布窗口为 2026-12-01 之后的每周二。\n\n## 回滚\n\n线上故障时先回滚，再排查。服务端用 node.js 20。\n"),
];

/// Said differently from the page, or carrying punctuation that has to survive.
const REPHRASED: &[(&str, &str)] = &[
    ("年假怎么请", "pages/请假.md"),
    ("我生病了请假要交什么材料", "pages/请假.md"),
    ("出差住酒店能报多少钱", "pages/报销.md"),
    ("在家办公要不要打卡", "pages/FAQ-远程.md"),
    ("v1.2 怎么发布", "pages/发布流程.md"),
    ("node.js 用的是哪个版本", "pages/发布流程.md"),
    ("release-pipeline 是什么", "pages/发布流程.md"),
    ("2026-12-01", "pages/发布流程.md"),
    ("中午休息到几点", "pages/工作时间.md"),
    ("新人第一天要带什么", "pages/入职.md"),
];

/// 1-based rank of `page` among the results for `question`.
fn rank_of(root: &Path, index: &Path, question: &str, page: &str) -> Option<usize> {
    let reply = search(root, index, &json!({ "query": question }));
    let v: Value = serde_json::from_str(&reply).unwrap();
    v["result"]["results"]
        .as_array()
        .unwrap()
        .iter()
        .position(|hit| hit["path"] == format!("wiki/{page}"))
        .map(|at| at + 1)
}

struct Report {
    total: usize,
    first: usize,
    top3: usize,
    misses: Vec<String>,
}

fn evaluate(root: &Path, index: &Path, cases: &[(String, String)]) -> Report {
    let mut report = Report {
        total: cases.len(),
        first: 0,
        top3: 0,
        misses: Vec::new(),
    };
    for (question, page) in cases {
        let rank = rank_of(root, index, question, page);
        report.first += usize::from(rank == Some(1));
        report.top3 += usize::from(rank.is_some_and(|r| r <= 3));
        if rank != Some(1) {
            report
                .misses
                .push(format!("{question} -> {page}: rank {rank:?}"));
        }
    }
    report
}

fn vault() -> (tempfile::TempDir, std::path::PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("knowledge");
    for (rel, text) in PAGES {
        let path = root.join("wiki").join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    (tmp, root)
}

#[test]
fn questions_find_the_page_that_answers_them() {
    let (tmp, root) = vault();
    let index = tmp.path().join("stale-index");
    let set: Value = serde_json::from_str(QUESTIONS).unwrap();
    let asked: Vec<(String, String)> = set["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| {
            (
                q["question"].as_str().unwrap().to_string(),
                q["expectedPage"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    let rephrased: Vec<(String, String)> = REPHRASED
        .iter()
        .map(|(q, p)| (q.to_string(), p.to_string()))
        .collect();

    let asked = evaluate(&root, &index, &asked);
    let rephrased = evaluate(&root, &index, &rephrased);
    for (name, r) in [("eval-20", &asked), ("rephrased", &rephrased)] {
        println!(
            "{name}: first {}/{}, top3 {}/{}\n  {}",
            r.first,
            r.total,
            r.top3,
            r.total,
            r.misses.join("\n  ")
        );
    }
    assert_eq!(asked.first, asked.total, "{:?}", asked.misses);
    // Two are out of reach of word matching: 出差住酒店 shares no word with
    // 差旅住宿, and the leave page says 证明 where the question says 材料.
    assert!(
        rephrased.first >= 7 && rephrased.top3 >= 8,
        "{:?}",
        rephrased.misses
    );
}

/// The closest-pages fallback must not turn "not written down" into an answer.
#[test]
fn questions_the_vault_does_not_cover_never_look_answered() {
    let (tmp, root) = vault();
    let index = tmp.path().join("stale-index");
    for question in [
        "股票期权怎么行权",
        "食堂今天吃什么",
        "kubernetes ingress 配置",
    ] {
        let reply = search(&root, &index, &json!({ "query": question }));
        let v: Value = serde_json::from_str(&reply).unwrap();
        let none = v["result"]["results"].as_array().unwrap().is_empty();
        assert!(none || v["result"]["partial"] == true, "{question}: {v}");
    }
}
