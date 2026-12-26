//! Ranked substring search over a reconciled documents index.
//!
//! Chinese two-character words are the common case, so this stays a substring
//! scan rather than an FTS tokenizer that cannot match them. Filename hits
//! sort ahead of body hits.

use std::collections::HashMap;

use serde::Serialize;

use super::IndexEntry;

const SNIPPET_RADIUS: usize = 42;
const DEFAULT_LIMIT: usize = 30;
const MAX_LIMIT: usize = 50;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub name: String,
    pub folder: String,
    pub snippet: String,
    pub match_kind: String,
    pub materialized: bool,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub results: Vec<SearchHit>,
    pub indexed: usize,
    /// Some files are still being read and match by name only.
    pub indexing: bool,
    pub query: String,
}

pub fn search_index(
    entries: &HashMap<String, IndexEntry>,
    query: &str,
    limit: usize,
) -> SearchResponse {
    let query = query.trim();
    let limit = if limit == 0 {
        DEFAULT_LIMIT
    } else {
        limit.clamp(1, MAX_LIMIT)
    };
    let terms = tokenize(query);
    if terms.is_empty() {
        return SearchResponse {
            results: Vec::new(),
            indexed: entries.len(),
            indexing: false,
            query: query.to_string(),
        };
    }

    let mut hits = Vec::new();
    for entry in entries.values() {
        if let Some(hit) = score_entry(entry, query, &terms) {
            hits.push(hit);
        }
    }
    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    hits.truncate(limit);
    SearchResponse {
        results: hits,
        indexed: entries.len(),
        indexing: false,
        query: query.to_string(),
    }
}

fn tokenize(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = query
        .split_whitespace()
        .map(|term| term.trim().to_lowercase())
        .filter(|term| !term.is_empty())
        .collect();
    if terms.is_empty() && !query.trim().is_empty() {
        terms.push(query.trim().to_lowercase());
    }
    terms
}

fn score_entry(entry: &IndexEntry, query: &str, terms: &[String]) -> Option<SearchHit> {
    let name_l = entry.name.to_lowercase();
    let path_l = entry.path.to_lowercase();
    let body_l = entry.body.to_lowercase();
    let query_l = query.to_lowercase();

    let mut matched_terms = 0;
    for term in terms {
        if name_l.contains(term) || path_l.contains(term) || body_l.contains(term) {
            matched_terms += 1;
        }
    }
    if matched_terms != terms.len() {
        return None;
    }

    let mut score = 10 * matched_terms as i32;
    let mut match_kind = "content";
    if name_l == query_l
        || name_l.trim_end_matches(&format!(".{}", extension(&entry.name))) == query_l
    {
        score += 120;
        match_kind = "filename";
    } else if name_l.contains(&query_l) || terms.iter().all(|t| name_l.contains(t)) {
        score += 80;
        match_kind = "filename";
    } else if path_l.contains(&query_l) {
        score += 50;
        match_kind = "path";
    } else {
        score += 20;
    }
    if entry.materialized {
        score += 5;
    }

    let snippet = if match_kind == "content" {
        snippet_around(
            &entry.body,
            terms.first().map(String::as_str).unwrap_or(query),
        )
    } else if !entry.materialized {
        format!("{} · 未下载", entry.path)
    } else if entry.body.is_empty() {
        entry.path.clone()
    } else {
        snippet_around(
            &entry.body,
            terms.first().map(String::as_str).unwrap_or(query),
        )
    };

    Some(SearchHit {
        path: entry.path.clone(),
        name: entry.name.clone(),
        folder: entry.folder.clone(),
        snippet,
        match_kind: match_kind.into(),
        materialized: entry.materialized,
        score,
    })
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn snippet_around(body: &str, needle: &str) -> String {
    if body.trim().is_empty() {
        return String::new();
    }
    let body_chars: Vec<char> = body.chars().collect();
    let lower: Vec<char> = body_chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let needle_chars: Vec<char> = needle
        .chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect();
    let at = find_sub(&lower, &needle_chars).unwrap_or(0);
    let end_of_match = (at + needle_chars.len().max(1)).min(body_chars.len());
    let start = at.saturating_sub(SNIPPET_RADIUS);
    let end = (end_of_match + SNIPPET_RADIUS).min(body_chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    for ch in &body_chars[start..end] {
        out.push(if *ch == '\n' || *ch == '\r' { ' ' } else { *ch });
    }
    if end < body_chars.len() {
        out.push('…');
    }
    out
}

fn find_sub(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()] == *needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, body: &str, materialized: bool) -> IndexEntry {
        let name = path.rsplit('/').next().unwrap().to_string();
        let folder = path.rsplit_once('/').unwrap().0.to_string();
        IndexEntry {
            path: path.into(),
            name,
            folder,
            content_hash: "h".into(),
            mtime: 1,
            size: body.len() as u64,
            materialized,
            extractor: "utf8".into(),
            body: body.into(),
            truncated: false,
            unread_pages: 0,
        }
    }

    #[test]
    fn snippet_keeps_the_matched_phrase() {
        let mut entries = HashMap::new();
        entries.insert(
            "documents/a.md".into(),
            entry("documents/a.md", "前文很多字 渠道对账口径 后文很多字", true),
        );
        let hits = search_index(&entries, "对账", 10);
        assert_eq!(hits.results.len(), 1);
        assert!(hits.results[0].snippet.contains("对账"));
    }

    #[test]
    fn all_terms_must_match() {
        let mut entries = HashMap::new();
        entries.insert(
            "documents/a.md".into(),
            entry("documents/a.md", "alpha only", true),
        );
        let hits = search_index(&entries, "alpha beta", 10);
        assert!(hits.results.is_empty());
    }

    #[test]
    fn empty_query_returns_no_hits() {
        let mut entries = HashMap::new();
        entries.insert(
            "documents/a.md".into(),
            entry("documents/a.md", "anything", true),
        );
        let hits = search_index(&entries, "   ", 10);
        assert!(hits.results.is_empty());
        assert_eq!(hits.indexed, 1);
    }

    #[test]
    fn search_is_case_insensitive_and_limit_truncates() {
        let mut entries = HashMap::new();
        entries.insert(
            "documents/Payroll.md".into(),
            entry("documents/Payroll.md", "calendar", true),
        );
        entries.insert(
            "documents/notes.md".into(),
            entry("documents/notes.md", "payroll notes", true),
        );
        let hits = search_index(&entries, "PAYROLL", 1);
        assert_eq!(hits.results.len(), 1);
        assert_eq!(hits.results[0].path, "documents/Payroll.md");
    }

    #[test]
    fn folder_path_can_match_when_filename_does_not() {
        let mut entries = HashMap::new();
        entries.insert(
            "documents/财务/readme.md".into(),
            entry("documents/财务/readme.md", "unrelated", true),
        );
        let hits = search_index(&entries, "财务", 10);
        assert_eq!(hits.results.len(), 1);
        assert_eq!(hits.results[0].match_kind, "path");
    }
}
