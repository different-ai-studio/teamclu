//! `kb:v1:` refs for knowledge search/read.
//!
//! Path and heading are percent-encoded so a `#` in the path cannot split the
//! ref. A bare vault-relative path is also accepted as a ref, because agents
//! copy `path` off a search hit as often as they copy `sourceRef`.
//!
//! `kb:v1:<path>#<heading>#2` is the second section of that name. Without the
//! number a hit under a repeated heading (`### 标准`) read back the first one.

use urlencoding::{decode, encode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SourceRef {
    pub(super) path: String,
    pub(super) heading: Option<String>,
    /// Which section of that name, from 1.
    pub(super) nth: usize,
}

pub(super) fn encode_source_ref(path: &str, heading: Option<&str>, nth: usize) -> String {
    let mut out = format!("kb:v1:{}", encode(path));
    if let Some(h) = heading.map(str::trim).filter(|h| !h.is_empty()) {
        out.push('#');
        out.push_str(&encode(h));
        if nth > 1 {
            out.push_str(&format!("#{nth}"));
        }
    }
    out
}

pub(super) fn decode_source_ref(raw: &str) -> Result<SourceRef, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("sourceRef is required".into());
    }
    let encoded = raw.strip_prefix("kb:v1:");
    let rest = encoded.unwrap_or(raw);
    let (path_part, mut heading_part) = match rest.split_once('#') {
        Some((p, h)) => (p, Some(h)),
        None => (rest, None),
    };
    // Only in an encoded ref, where a `#` of the heading itself is `%23`.
    let mut nth = 1;
    if let Some((heading, number)) = encoded
        .and(heading_part)
        .and_then(|part| part.rsplit_once('#'))
    {
        if let Ok(n) = number.parse::<usize>() {
            heading_part = Some(heading);
            nth = n.max(1);
        }
    }
    let path = decode(path_part)
        .map_err(|e| format!("invalid sourceRef path: {e}"))?
        .into_owned();
    if path.trim().is_empty() {
        return Err("sourceRef path is empty".into());
    }
    let heading = match heading_part {
        Some(h) if !h.is_empty() => Some(
            decode(h)
                .map_err(|e| format!("invalid sourceRef heading: {e}"))?
                .into_owned(),
        ),
        _ => None,
    };
    Ok(SourceRef { path, heading, nth })
}

struct Heading {
    /// Chars before its line.
    at: usize,
    line: usize,
    level: u8,
    text: String,
}

/// The page's ATX headings. Frontmatter and fenced code have none: `# 停止服务`
/// in a shell example is a comment, and taking it for a heading cut the section
/// around it short.
fn headings(content: &str) -> Vec<Heading> {
    let skip = frontmatter_len(content);
    let mut out = Vec::new();
    let mut fence = Fence::default();
    let mut pos = 0usize;
    // `split_inclusive`, not `lines`: the latter drops the `\r` of a CRLF file,
    // and the offset then drifts one char per line.
    for (line, raw) in content.split_inclusive('\n').enumerate() {
        let at = pos;
        pos += raw.chars().count();
        if at < skip || fence.covers(raw) {
            continue;
        }
        if let Some((level, text)) = parse_atx(raw) {
            out.push(Heading {
                at,
                line,
                level,
                text,
            });
        }
    }
    out
}

/// The fenced code block being read, if any: its mark and the mark's length.
#[derive(Default)]
struct Fence(Option<(char, usize)>);

impl Fence {
    /// Whether `line` is part of a code block, its fences included.
    fn covers(&mut self, line: &str) -> bool {
        let text = line.trim();
        let mark = text.chars().next().unwrap_or(' ');
        let run = text.chars().take_while(|c| *c == mark).count();
        let is_mark = matches!(mark, '`' | '~') && run >= 3;
        match self.0 {
            Some((open, len)) => {
                if is_mark && mark == open && run >= len && run == text.chars().count() {
                    self.0 = None;
                }
                true
            }
            // ````a```` on one line is inline code.
            None if is_mark && !(mark == '`' && text[run..].contains('`')) => {
                self.0 = Some((mark, run));
                true
            }
            None => false,
        }
    }
}

/// Last heading whose start sits at or before `char_offset`, and which of the
/// page's headings with that text it is, from 1.
pub(super) fn heading_at(content: &str, char_offset: usize) -> Option<(String, usize)> {
    let mut before: Vec<String> = headings(content)
        .into_iter()
        .take_while(|h| h.at <= char_offset)
        .map(|h| h.text)
        .collect();
    let last = before.pop()?;
    let nth = 1 + before.iter().filter(|text| **text == last).count();
    Some((last, nth))
}

/// Text of every heading below the page title, one per line.
pub(super) fn subheadings(content: &str) -> String {
    headings(content)
        .into_iter()
        .filter(|h| h.level > 1)
        .map(|h| h.text)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Chars taken by leading frontmatter and the page's own title line.
pub(super) fn body_start(content: &str) -> usize {
    let start = frontmatter_len(content);
    let rest: String = content.chars().skip(start).collect();
    let mut pos = start;
    for line in rest.split_inclusive('\n') {
        pos += line.chars().count();
        if !line.trim().is_empty() {
            return if line.starts_with("# ") { pos } else { start };
        }
    }
    start
}

fn frontmatter_len(content: &str) -> usize {
    let mut pos = 0usize;
    for (i, line) in content.split_inclusive('\n').enumerate() {
        if i == 0 && line.trim() != "---" {
            return 0;
        }
        pos += line.chars().count();
        if i > 0 && line.trim() == "---" {
            return pos;
        }
    }
    0
}

/// Body of `heading` until the next same-or-higher ATX heading.
/// Whole page (minus leading frontmatter) when `heading` is none or missing.
/// `nth` picks among headings with the same text, from 1.
pub(super) fn extract_section(content: &str, heading: Option<&str>, nth: usize) -> String {
    let Some(want) = heading.map(str::trim).filter(|h| !h.is_empty()) else {
        return strip_frontmatter(content);
    };
    let all = headings(content);
    let Some(start) = all
        .iter()
        .enumerate()
        .filter(|(_, h)| h.text == want)
        .map(|(i, _)| i)
        .nth(nth.max(1) - 1)
    else {
        return strip_frontmatter(content);
    };
    let from = all[start].line;
    let len = all[start + 1..]
        .iter()
        .find(|h| h.level <= all[start].level)
        .map_or(usize::MAX, |h| h.line - from);
    let lines: Vec<&str> = content.lines().skip(from).take(len).collect();
    lines.join("\n").trim_end().to_string()
}

pub(super) fn page_title(content: &str) -> String {
    headings(content)
        .into_iter()
        .find(|h| h.level == 1)
        .map(|h| h.text)
        .unwrap_or_default()
}

/// A file's text without the byte-order mark Notepad puts in front, which would
/// hide the frontmatter or the title behind it.
pub(super) fn without_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

pub(super) fn updated_at(content: &str) -> Option<String> {
    let mut lines = content.lines();
    if lines.next().map(str::trim) != Some("---") {
        return None;
    }
    for line in lines {
        let line = line.trim();
        if line == "---" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim();
            let v = v.trim().trim_matches(['"', '\'']);
            // `reviewed` is the date on a page published from the inbox.
            if matches!(k, "updated" | "last-verified" | "reviewed") {
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn parse_atx(line: &str) -> Option<(u8, String)> {
    let rest = line.trim_start();
    let hashes = rest.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let after = rest.get(hashes..)?;
    if !after.starts_with(' ') && !after.starts_with('\t') {
        return None;
    }
    let text = after.trim();
    // Closing hashes stand apart from the text: `## C# ##` is C#.
    let unclosed = text.trim_end_matches('#');
    let text = if unclosed.is_empty() || unclosed.ends_with(char::is_whitespace) {
        unclosed.trim_end()
    } else {
        text
    };
    if text.is_empty() {
        return None;
    }
    Some((hashes as u8, text.to_string()))
}

fn strip_frontmatter(content: &str) -> String {
    let mut lines = content.lines();
    if lines.next().map(str::trim) != Some("---") {
        return content.to_string();
    }
    for line in lines.by_ref() {
        if line.trim() == "---" {
            let rest: Vec<&str> = lines.collect();
            return rest.join("\n");
        }
    }
    content.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_encodes_slash_and_hash_in_path() {
        let r = encode_source_ref("40-runbooks/a.md", Some("回滚步骤"), 1);
        assert!(r.starts_with("kb:v1:"));
        let got = decode_source_ref(&r).unwrap();
        assert_eq!(got.path, "40-runbooks/a.md");
        assert_eq!(got.heading.as_deref(), Some("回滚步骤"));
        assert_eq!(got.nth, 1);

        // A `#` that belongs to the heading is not a section number.
        let r = encode_source_ref("C#/a.md", Some("第#3"), 2);
        let got = decode_source_ref(&r).unwrap();
        assert_eq!(got.path, "C#/a.md");
        assert_eq!(got.heading.as_deref(), Some("第#3"));
        assert_eq!(got.nth, 2);
    }

    #[test]
    fn a_bare_path_is_a_ref() {
        let got = decode_source_ref("40-runbooks/a.md").unwrap();
        assert_eq!(got.path, "40-runbooks/a.md");
        assert_eq!(got.heading, None);
    }

    #[test]
    fn extract_section_stops_at_next_same_level_heading() {
        let page = "# Title\n\nintro\n\n## 回滚步骤\n\ndo this\n\n## 其他\n\nnope\n";
        let section = extract_section(page, Some("回滚步骤"), 1);
        assert!(section.contains("do this"));
        assert!(!section.contains("nope"));
    }

    #[test]
    fn a_comment_in_a_code_block_is_not_a_heading() {
        let page = "# 故障\n\n## 回滚\n\n```bash\n# 停止服务\nstop\n```\n\n通知财务\n\n## 其他\n";
        let section = extract_section(page, Some("回滚"), 1);
        assert!(section.contains("stop") && section.contains("通知财务"));
        assert!(!section.contains("其他"));
        let at = page[..page.find("通知财务").unwrap()].chars().count();
        assert_eq!(heading_at(page, at), Some(("回滚".to_string(), 1)));
        assert_eq!(page_title("```\n# no\n```\n# yes\n"), "yes");
    }

    #[test]
    fn sections_with_the_same_heading_are_told_apart() {
        let page = "# 报销\n\n## 差旅\n\n### 标准\n\n三百\n\n## 招待\n\n### 标准\n\n一百五\n";
        let at = page[..page.find("一百五").unwrap()].chars().count();
        let (heading, nth) = heading_at(page, at).unwrap();
        assert_eq!((heading.as_str(), nth), ("标准", 2));
        let section = extract_section(page, Some(&heading), nth);
        assert!(section.contains("一百五") && !section.contains("三百"));
    }

    #[test]
    fn frontmatter_comments_and_hashes_in_a_title_are_read_right() {
        assert_eq!(page_title("---\n# 脚本生成\ntype: page\n---\n\n# C#\n"), "C#");
        assert_eq!(page_title("# 标题 ##\n"), "标题");
        assert_eq!(
            updated_at("---\nreviewed: 2026-01-01\n---\n").as_deref(),
            Some("2026-01-01")
        );
    }
}
