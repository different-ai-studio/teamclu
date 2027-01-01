//! Search across the vault: read the pages, match substrings, highlight.
//!
//! **There is no index.** The previous implementation kept an SQLite FTS5
//! table with the `trigram` tokenizer, and it did not deliver what the tool
//! promises for the language this vault is mostly written in:
//!
//! - trigram cannot match a query shorter than three characters, and the most
//!   common Chinese word is two — 渠道, 支付, 对账, 口径, 履约. Those fell back
//!   to a `LIKE` scan of the whole table, so the index was not used on the main
//!   path anyway.
//! - that fallback scanned `body` only, so a term appearing solely in a page's
//!   title missed the page entirely.
//! - `snippet()` in a query with no `MATCH` returns the opening of the document
//!   with no highlight at all, while the MCP manifest promises a highlighted
//!   one.
//!
//! Scanning in memory costs about the same. `search` already walked the whole
//! tree and read every changed file; a vault is a few hundred pages (500 files
//! / 1.2 MiB measures at 26ms in *Python*). In exchange it drops a C
//! dependency — the one whose second copy of sqlite3 broke linking on Linux
//! and Windows — gives Chinese and English identical behaviour, and makes the
//! highlight real for both.
//!
//! If a vault ever grows past the point where this is comfortable, the engine
//! to reach for is `libsql`, already in the dependency tree via
//! `teamclu-gateway`, rather than a second SQLite.

use std::path::Path;

use serde_json::{json, Value};

use super::source_ref::{
    body_start, encode_source_ref, heading_at, page_title, subheadings, updated_at, without_bom,
};
use super::text_match::{self, Text};
use super::{collect_md_files, err, ok, str_field, MAX_SEARCH_RESULTS};

/// Characters of context kept either side of the matched term.
const SNIPPET_RADIUS: usize = 40;

/// Remove an index left behind by a build that kept one.
///
/// Named files only, never the directory wholesale: one of these paths is
/// inside a user's vault. Best-effort — a failure just leaves a stale file.
pub(super) fn drop_stale_index(dir: &Path) {
    if !dir.exists() {
        return;
    }
    for name in ["fts.sqlite", "fts.sqlite-wal", "fts.sqlite-shm"] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    // Only if we emptied it; anything else in there is not ours.
    let _ = std::fs::remove_dir(dir);
}

/// One page that matched, and where.
struct Hit {
    path: String,
    title: String,
    heading: Option<String>,
    /// Which section of that name, from 1.
    heading_nth: usize,
    snippet: String,
    snippet_plain: String,
    content_hash: String,
    updated_at: Option<String>,
}

/// Points for a page, given what it is for.
///
/// `wiki/index.md` and `_schema.md` name every subject and answer none, so on
/// text alone they would outrank the pages they point at. Wiki pages win a tie
/// with hand-written ones, as the agent prompt says they should.
fn adjust(path: &str, score: &mut text_match::Score) {
    if path == "wiki/index.md" || path == "_schema.md" {
        score.points *= 0.4;
        score.factor = 0.4;
    } else if path.starts_with("wiki/pages/") {
        score.points += 1.0;
    }
}

pub(super) fn search(root: &Path, stale_index_dir: &Path, payload: &Value) -> String {
    let Some(query) = str_field(payload, "query") else {
        return err("invalid_query", "query is required");
    };
    if !root.is_dir() {
        return ok(json!({ "results": [], "vaultExists": false }));
    }
    // Both places an older build could have written one: inside the vault
    // (where the sync engine uploaded it to the whole team) and beside the
    // team's state.
    drop_stale_index(&root.join(".index"));
    drop_stale_index(stale_index_dir);

    let terms = text_match::parse_query(query);
    if terms.is_empty() {
        return ok(json!({ "results": [], "vaultExists": true }));
    }

    let limit = payload
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(MAX_SEARCH_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS);
    let path_prefix = str_field(payload, "pathPrefix").unwrap_or("");
    if path_prefix.contains("..") {
        return err("invalid_path", "pathPrefix must not contain '..'");
    }

    let mut files = Vec::new();
    collect_md_files(root, root, &mut files);
    files.sort();

    let mut pages = 0usize;
    let mut hits: Vec<(text_match::Score, Hit)> = Vec::new();
    for (rel, abs) in &files {
        let Ok(raw) = std::fs::read_to_string(abs) else {
            continue;
        };
        let content = without_bom(&raw);
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !path_prefix.is_empty() && !rel_str.starts_with(path_prefix) {
            continue;
        }
        pages += 1;
        let title = {
            let t = page_title(content);
            if t.is_empty() {
                rel_str.clone()
            } else {
                t
            }
        };

        let body = Text::new(content);
        let Some(mut score) = text_match::score(
            &terms,
            &Text::new(&title),
            &Text::new(&subheadings(content)),
            &body,
            None,
        ) else {
            continue;
        };
        adjust(&rel_str, &mut score);
        let skip = body_start(content);
        let found = text_match::locate(&terms, &body, skip);
        let (heading, heading_nth) = found
            .and_then(|(at, _)| heading_at(content, at))
            .unwrap_or_else(|| (title.clone(), 1));
        // A title-only match shows the opening of the page instead of nothing.
        let (snippet, snippet_plain) = match found {
            Some(range) => (
                text_match::snippet(&body, range, SNIPPET_RADIUS, "<b>", "</b>"),
                text_match::snippet(&body, range, SNIPPET_RADIUS, "", ""),
            ),
            None => {
                let text = text_match::opening(&body, skip, SNIPPET_RADIUS * 2);
                (text.clone(), text)
            }
        };
        let hit = Hit {
            path: rel_str,
            title,
            heading: Some(heading),
            heading_nth,
            snippet,
            snippet_plain,
            content_hash: crate::sync::oss::crypto::sha256_hex(raw.as_bytes()),
            updated_at: updated_at(content),
        };
        hits.push((score, hit));
    }

    // Every page is scored before any is dropped. Stopping at the first few
    // hundred hits lost the best answer whenever its path sorted late, and
    // `wiki/` sorts after everything.
    let partial = text_match::rank(&mut hits, pages);
    let total = hits.len();
    hits.truncate(limit);

    let results: Vec<Value> = hits
        .into_iter()
        .map(|(_, h)| {
            let source_ref = encode_source_ref(&h.path, h.heading.as_deref(), h.heading_nth);
            json!({
                "path": h.path,
                "title": h.title,
                "heading": h.heading,
                "snippet": h.snippet,
                "snippetPlain": h.snippet_plain,
                "contentHash": h.content_hash,
                "sourceRef": source_ref,
                "updatedAt": h.updated_at,
            })
        })
        .collect();
    ok(json!({
        "results": results,
        "vaultExists": true,
        "engine": "substring",
        // How many pages matched, so a caller can tell 8 of 8 from 8 of 300.
        "totalMatches": total,
        // No page has every term; these are the closest there are.
        "partial": partial,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("40-runbooks")).unwrap();
        std::fs::write(
            root.join("40-runbooks/push-outage.md"),
            "# Push outage\n\n排查步骤：先看渠道健康度，再看支付回调。\nCheck the channel status page.\n",
        )
        .unwrap();
        std::fs::write(
            root.join("20-domains-index.md"),
            "# 渠道口径\n\n本页解释各项定义。\n",
        )
        .unwrap();
        std::fs::write(root.join("00-home.md"), "# Home\nnothing relevant\n").unwrap();
        tmp
    }

    /// Common word, late path: the page named for it must still come first.
    #[test]
    fn the_best_page_is_found_however_many_match_before_it() {
        let tmp = tempfile::tempdir().unwrap();
        for i in 0..250 {
            std::fs::write(
                tmp.path().join(format!("{i:03}.md")),
                "# 周报\n\n提到了渠道。\n",
            )
            .unwrap();
        }
        std::fs::create_dir_all(tmp.path().join("wiki/pages")).unwrap();
        std::fs::write(
            tmp.path().join("wiki/pages/渠道.md"),
            "---\nsummary: 渠道总览\n---\n\n# 渠道\n\n## 定义\n\n渠道是指合作方。\n",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("wiki/index.md"),
            "# LLM Wiki\n\n- [[pages/渠道|渠道]] — 渠道总览\n",
        )
        .unwrap();
        let v = run(tmp.path(), "渠道");
        let first = &v["result"]["results"][0];
        assert_eq!(first["path"], "wiki/pages/渠道.md", "{first}");
        assert_eq!(first["heading"], "定义", "cites the body, not frontmatter");
        assert_eq!(v["result"]["totalMatches"], 252);
        assert_eq!(v["result"]["partial"], false);
    }

    #[test]
    fn headings_survive_windows_line_endings() {
        let tmp = tempfile::tempdir().unwrap();
        let filler = "x\r\n".repeat(60);
        std::fs::write(
            tmp.path().join("a.md"),
            format!("# T\r\n\r\n## 甲\r\n{filler}渠道\r\n## 乙\r\n别的\r\n"),
        )
        .unwrap();
        assert_eq!(
            run(tmp.path(), "渠道")["result"]["results"][0]["heading"],
            "甲"
        );
    }

    fn run(root: &Path, query: &str) -> Value {
        let idx = tempfile::tempdir().unwrap();
        serde_json::from_str(&search(root, idx.path(), &json!({ "query": query }))).unwrap()
    }

    /// The case the FTS5 index could never serve: a two-character Chinese word.
    #[test]
    fn a_two_character_chinese_word_matches_and_highlights() {
        let tmp = vault();
        let v = run(tmp.path(), "渠道");
        assert_eq!(v["ok"], true, "{v}");
        let results = v["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 2, "{v}");

        // The page titled 渠道口径 sorts above the one that merely mentions it.
        assert_eq!(results[0]["path"], "20-domains-index.md");
        let snippet = results[1]["snippet"].as_str().unwrap();
        assert!(
            snippet.contains("<b>渠道</b>"),
            "the snippet must highlight the term, got {snippet}"
        );
    }

    /// The old `LIKE` fallback searched the body alone.
    #[test]
    fn a_term_only_in_the_title_still_finds_the_page() {
        let tmp = vault();
        let v = run(tmp.path(), "outage");
        let results = v["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{v}");
        assert_eq!(results[0]["path"], "40-runbooks/push-outage.md");
    }

    #[test]
    fn a_full_match_needs_every_term_and_english_is_case_insensitive() {
        let tmp = vault();
        assert_eq!(
            run(tmp.path(), "CHANNEL status")["result"]["results"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        // 支付 is on one page and 口径 on another. Neither satisfies both, so
        // they come back marked as not a full match.
        let v = run(tmp.path(), "支付 口径");
        assert_eq!(v["result"]["results"].as_array().unwrap().len(), 2, "{v}");
        assert_eq!(v["result"]["partial"], true);
        assert_eq!(
            run(tmp.path(), "CHANNEL status")["result"]["partial"],
            false
        );
        assert_eq!(run(tmp.path(), "zzz")["result"]["results"], json!([]));
    }

    #[test]
    fn searching_writes_nothing_into_the_vault() {
        let tmp = vault();
        let before: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        let _ = run(tmp.path(), "渠道");
        let after: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(before.len(), after.len(), "vault gained entries");
    }

    /// An index written by an older build is cleared out on the next search —
    /// in the vault it was being uploaded to the whole team.
    #[test]
    fn a_stale_index_is_removed_from_both_places() {
        let tmp = vault();
        let idx = tempfile::tempdir().unwrap();
        for dir in [
            tmp.path().join(".index"),
            idx.path().join("knowledge-index"),
        ] {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("fts.sqlite"), b"stale").unwrap();
            std::fs::write(dir.join("fts.sqlite-wal"), b"stale").unwrap();
        }
        let reply = search(
            tmp.path(),
            &idx.path().join("knowledge-index"),
            &json!({ "query": "渠道" }),
        );
        assert!(reply.contains("\"ok\":true"));
        assert!(!tmp.path().join(".index").exists());
        assert!(!idx.path().join("knowledge-index").exists());
    }

    /// …but only the files we put there.
    #[test]
    fn stale_cleanup_leaves_foreign_files_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".index");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("notes.txt"), b"mine").unwrap();
        drop_stale_index(&dir);
        assert!(dir.join("notes.txt").exists());
    }

    #[test]
    fn a_hit_carries_source_ref_hash_heading_and_plain_snippet() {
        let tmp = vault();
        let results = run(tmp.path(), "outage")["result"]["results"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(results.len(), 1);
        let hit = &results[0];
        assert_eq!(hit["path"], "40-runbooks/push-outage.md");
        assert_eq!(hit["title"], "Push outage");
        assert_eq!(hit["heading"], "Push outage");
        let source_ref = hit["sourceRef"].as_str().unwrap();
        assert!(
            source_ref.starts_with("kb:v1:"),
            "sourceRef must be parseable, got {source_ref}"
        );
        assert!(source_ref.contains("40-runbooks"));
        let hash = hit["contentHash"].as_str().unwrap();
        assert_eq!(hash.len(), 64, "{hash}");
        let plain = hit["snippetPlain"].as_str().unwrap();
        assert!(!plain.contains("<b>"), "{plain}");
        assert!(
            plain.to_lowercase().contains("outage")
                || hit["snippet"].as_str().unwrap().contains("<b>")
        );
    }

    #[test]
    fn limit_truncates_results_without_changing_title_first_order() {
        let tmp = vault();
        let idx = tempfile::tempdir().unwrap();
        let v: Value = serde_json::from_str(&search(
            tmp.path(),
            idx.path(),
            &json!({ "query": "渠道", "limit": 1 }),
        ))
        .unwrap();
        let results = v["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{v}");
        assert_eq!(results[0]["path"], "20-domains-index.md");
    }

    #[test]
    fn path_prefix_keeps_only_matching_pages() {
        let tmp = vault();
        let idx = tempfile::tempdir().unwrap();
        let v: Value = serde_json::from_str(&search(
            tmp.path(),
            idx.path(),
            &json!({ "query": "渠道", "pathPrefix": "40-runbooks/" }),
        ))
        .unwrap();
        let results = v["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{v}");
        assert_eq!(results[0]["path"], "40-runbooks/push-outage.md");
    }
}
