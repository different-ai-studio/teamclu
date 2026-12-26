//! Term matching shared by `knowledge_search` and `document_search`.
//!
//! Still no index and no tokenizer dictionary (see `search.rs` for why). What
//! this adds over a plain substring test:
//!
//! - **Punctuation inside a word stays.** The query used to be reduced to its
//!   alphanumerics, so `v1.2` looked for `v12` and `push-outage` for
//!   `pushoutage`: strings no page contains.
//! - **CJK punctuation separates words.** `渠道、支付` is two terms.
//! - **A Chinese question finds its page.** People type `年假怎么请`, the page
//!   says `年假申请`. When a run of CJK text is not on the page verbatim, its
//!   question words are dropped and the rest is compared as character pairs.
//!
//! An exact hit always scores above a pair-wise one.

/// Question words and particles that say nothing about the subject. Longest
/// first, so `怎么办` is not left as a stray `办`.
const CJK_NOISE: &[&str] = &[
    "是什么意思",
    "有没有",
    "能不能",
    "可不可以",
    "是不是",
    "为什么",
    "怎么办",
    "怎么样",
    "什么时候",
    "多长时间",
    "哪一天",
    "哪几个",
    "本公司",
    "指什么",
    "怎么",
    "怎样",
    "如何",
    "什么",
    "哪些",
    "哪个",
    "哪里",
    "哪儿",
    "哪天",
    "多少",
    "多久",
    "几点",
    "几次",
    "是否",
    "可以",
    "能否",
    "需要",
    "应该",
    "请问",
    "一下",
    "我们",
    "你们",
    "咱们",
];

/// Single characters that say nothing by themselves. They also occur inside
/// real words, so they are only dropped where `KEPT_WORDS` does not cover them.
const CJK_PARTICLES: &[char] = &[
    '谁', '吗', '呢', '吧', '啊', '的', '了', '我', '你', '要', '有', '是', '在',
];

/// Words that contain a particle and must survive it.
const KEPT_WORDS: &[&str] = &[
    "要求", "要点", "要素", "要件", "主要", "重要", "必要", "摘要", "纪要", "概要", "简要", "有效",
    "有限", "有关", "有偿", "有权", "有害", "有机", "所有", "现有", "拥有", "持有", "占有", "专有",
    "私有", "公有", "共有", "自有", "特有", "国有", "在职", "在线", "在途", "在岗", "在校", "在建",
    "在库", "在籍", "存在", "内在", "潜在", "目的", "标的", "了解", "是非", "我司", "我方",
];

const LATIN_NOISE: &[&str] = &[
    "a", "an", "the", "is", "are", "was", "were", "do", "does", "did", "how", "what", "when",
    "where", "which", "who", "why", "to", "of", "in", "on", "for", "and", "or", "i", "we", "my",
    "our", "can", "should", "with",
];

/// Map one char to one char: full-width ASCII to half-width, then lowercase.
///
/// 1:1 on purpose. `str::to_lowercase` can change a string's length (`İ`
/// becomes two chars), and offsets found in the folded text are used to cut
/// snippets out of the original.
fn fold(c: char) -> char {
    let c = match c {
        '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
        '\u{3000}' => ' ',
        _ => c,
    };
    c.to_lowercase().next().unwrap_or(c)
}

fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{3040}'..='\u{30ff}'
        | '\u{3400}'..='\u{4dbf}'
        | '\u{4e00}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7af}'
        | '\u{f900}'..='\u{faff}'
        | '\u{20000}'..='\u{323af}')
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Page text plus its folded form. The two have the same number of chars.
pub(crate) struct Text {
    original: Vec<char>,
    folded: String,
}

impl Text {
    pub(crate) fn new(text: &str) -> Self {
        Self {
            original: text.chars().collect(),
            folded: text.chars().map(fold).collect(),
        }
    }

    /// `b端` is not in `web端`, nor `5天` in `15天`: a needle that runs from
    /// letters or digits into CJK has to start where the word does.
    pub(crate) fn contains(&self, needle: &str) -> bool {
        let latin_start = needle.starts_with(|c: char| c.is_ascii_alphanumeric());
        if !latin_start || !needle.chars().any(is_cjk) {
            return self.folded.contains(needle);
        }
        self.folded
            .match_indices(needle)
            .any(|(at, _)| !self.folded[..at].ends_with(|c: char| c.is_ascii_alphanumeric()))
    }

    fn has(&self, piece: &Piece) -> bool {
        self.contains(&piece.text) || piece.spaced.as_ref().is_some_and(|s| self.contains(s))
    }

    fn count(&self, needle: &str, cap: usize) -> usize {
        self.folded.matches(needle).take(cap).count()
    }

    fn char_index(&self, byte: usize) -> usize {
        self.folded[..byte].chars().count()
    }

    fn byte_index(&self, chars: usize) -> usize {
        self.folded
            .char_indices()
            .nth(chars)
            .map(|(at, _)| at)
            .unwrap_or(self.folded.len())
    }
}

/// How one term met one text.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Hit {
    None,
    /// Share of the term's pieces found, `0.0..=1.0`.
    Pieces(f32),
    Exact,
}

/// Part of a term, looked for as it is.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Piece {
    text: String,
    /// `b 端` for `b端`: people write both.
    spaced: Option<String>,
}

impl Piece {
    fn new(text: impl Into<String>) -> Self {
        let text = text.into();
        let mut spaced = String::new();
        let mut last: Option<char> = None;
        for c in text.chars() {
            if last.is_some_and(|last| is_cjk(last) != is_cjk(c)) {
                spaced.push(' ');
            }
            spaced.push(c);
            last = Some(c);
        }
        let spaced = (spaced != text).then_some(spaced);
        Self { text, spaced }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Term {
    /// The term as typed, folded.
    exact: String,
    /// Words that must all be present for a piece-wise match.
    words: Vec<Piece>,
    /// Overlapping CJK character pairs; most of them must be present.
    pairs: Vec<Piece>,
    /// Say how close a page is, and never that it matches: the `api` of `api层`.
    hints: Vec<Piece>,
}

impl Term {
    fn new(run: &str) -> Self {
        // `None` is where a question word was: what stood on either side of it
        // was not one word.
        let mut parts: Vec<Option<(bool, String)>> = Vec::new();
        for (cjk, segment) in script_segments(run) {
            if cjk {
                parts.extend(
                    subject_parts(&segment)
                        .into_iter()
                        .map(|p| p.map(|p| (true, p))),
                );
            } else {
                parts.push(Some((false, segment)));
            }
        }
        let mut words = Vec::new();
        let mut pairs = Vec::new();
        let mut hints = Vec::new();
        let mut singles = Vec::new();
        for (i, part) in parts.iter().enumerate() {
            let Some((cjk, segment)) = part else {
                continue;
            };
            if *cjk {
                push_pairs(segment, &mut pairs);
                if segment.chars().count() == 1 {
                    singles.push(segment);
                }
                continue;
            }
            let beside = |at: Option<usize>| match at.and_then(|at| parts.get(at)) {
                Some(Some((true, beside))) => Some(beside.as_str()),
                _ => None,
            };
            // A lone letter or digit is on every page, and a lone character
            // makes no pair, so `B端` and `30天` are matched as written.
            let lone = segment.chars().count() == 1;
            let after = beside(Some(i + 1))
                .filter(|s| lone || s.chars().count() == 1)
                .and_then(|s| s.chars().next());
            let before = beside(i.checked_sub(1))
                .filter(|_| lone && after.is_none())
                .and_then(|s| s.chars().last());
            if after.is_none() && before.is_none() {
                push_words(segment, &mut words);
                continue;
            }
            let glued: String = before
                .into_iter()
                .chain(segment.chars())
                .chain(after)
                .collect();
            push_piece(&glued, &mut words);
            if !lone {
                push_words(segment, &mut hints);
            }
        }
        // `税` alone is the subject. Beside other words it is left out: the 请
        // of 年假怎么请 is not on a page about 年假申请.
        if words.is_empty() && pairs.is_empty() {
            singles.into_iter().for_each(|s| push_piece(s, &mut words));
        }
        Self {
            exact: run.to_string(),
            words,
            pairs,
            hints,
        }
    }

    /// Nothing left once question words are gone.
    fn is_noise(&self) -> bool {
        LATIN_NOISE.contains(&self.exact.as_str())
            || (self.words.is_empty() && self.pairs.is_empty())
    }

    fn pieces(&self) -> impl Iterator<Item = &Piece> {
        self.words.iter().chain(self.pairs.iter())
    }

    fn share_in(&self, text: &Text) -> f32 {
        let total = self.words.len() + self.pairs.len();
        if total == 0 {
            return 0.0;
        }
        self.pieces().filter(|p| text.has(p)).count() as f32 / total as f32
    }

    /// Match against a page seen as several texts (title, body, path): a piece
    /// counts when any of them has it.
    pub(crate) fn hit(&self, texts: &[&Text]) -> Hit {
        if texts.iter().any(|t| t.contains(&self.exact)) {
            return Hit::Exact;
        }
        let has = |p: &Piece| texts.iter().any(|t| t.has(p));
        if self.words.is_empty() && self.pairs.is_empty() {
            return Hit::None;
        }
        if !self.words.iter().all(has) {
            return Hit::None;
        }
        let found = self.pairs.iter().filter(|p| has(p)).count();
        // Two words written together give one pair spanning them, which a page
        // using the words apart cannot have: 渠道流程 is 渠道, 道流, 流程. Three
        // in five allows for that and still refuses half a match.
        if found * 5 < self.pairs.len() * 3 {
            return Hit::None;
        }
        let total = self.words.len() + self.pairs.len();
        Hit::Pieces((self.words.len() + found) as f32 / total as f32)
    }
}

/// Split a folded query into terms. Empty when it holds no letters or digits.
pub(crate) fn parse_query(query: &str) -> Vec<Term> {
    let chars: Vec<char> = query.chars().map(fold).collect();
    let mut runs: Vec<String> = Vec::new();
    let mut run = String::new();
    for (i, &c) in chars.iter().enumerate() {
        let prev = i.checked_sub(1).map(|p| chars[p]);
        let next = chars.get(i + 1).copied();
        if is_word(c) || joins(prev, c, next) {
            run.push(c);
        } else if !run.is_empty() {
            runs.push(std::mem::take(&mut run));
        }
    }
    if !run.is_empty() {
        runs.push(run);
    }
    let mut terms: Vec<Term> = Vec::new();
    for run in runs {
        let term = Term::new(&run);
        if !terms.contains(&term) {
            terms.push(term);
        }
    }
    // `怎么 请假` asks about 请假. A query of nothing but such words is still
    // searched as typed.
    if terms.iter().any(|t| !t.is_noise()) {
        terms.retain(|t| !t.is_noise());
    }
    terms
}

/// Punctuation that belongs to the word around it: `v1.2`, `push-outage`,
/// `c++`.
fn joins(prev: Option<char>, c: char, next: Option<char>) -> bool {
    let latin = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    match c {
        '+' | '#' => latin(prev) || prev == Some('+'),
        '.' | '-' | '/' | '@' | ':' | '&' | '\'' => latin(prev) && latin(next),
        _ => false,
    }
}

fn script_segments(run: &str) -> Vec<(bool, String)> {
    let mut out: Vec<(bool, String)> = Vec::new();
    for c in run.chars() {
        let cjk = is_cjk(c);
        match out.last_mut() {
            Some((kind, segment)) if *kind == cjk => segment.push(c),
            _ => out.push((cjk, c.to_string())),
        }
    }
    out
}

fn push_piece(text: &str, pieces: &mut Vec<Piece>) {
    if !pieces.iter().any(|p| p.text == text) {
        pieces.push(Piece::new(text));
    }
}

fn push_words(segment: &str, words: &mut Vec<Piece>) {
    let parts: Vec<&str> = segment
        .split(|c: char| !is_word(c))
        .filter(|p| !p.is_empty())
        .collect();
    // `push-outage` may be written `push outage`. A version or a date must not
    // come apart: every page has a `12` somewhere.
    let splits = parts.len() > 1
        && parts
            .iter()
            .all(|p| p.chars().count() >= 2 && p.chars().any(char::is_alphabetic));
    if splits {
        parts.into_iter().for_each(|part| push_piece(part, words));
    } else {
        push_piece(segment, words);
    }
}

fn push_pairs(part: &str, pairs: &mut Vec<Piece>) {
    let chars: Vec<char> = part.chars().collect();
    for pair in chars.windows(2) {
        push_piece(&pair.iter().collect::<String>(), pairs);
    }
}

/// A run of CJK text without its question words; `None` marks where one was.
fn subject_parts(segment: &str) -> Vec<Option<String>> {
    let mut rest = segment.to_string();
    for noise in CJK_NOISE {
        rest = rest.replace(noise, " ");
    }
    let mut out = Vec::new();
    for (n, part) in rest.split(' ').enumerate() {
        if n > 0 {
            out.push(None);
        }
        let chars: Vec<char> = part.chars().collect();
        let mut kept = vec![false; chars.len()];
        for word in KEPT_WORDS {
            for (at, found) in part.match_indices(word) {
                let from = part[..at].chars().count();
                kept[from..from + found.chars().count()].fill(true);
            }
        }
        // A two-character word the list does not have: 有价, 在案.
        if let [first, second] = chars[..] {
            if matches!(first, '要' | '有' | '是' | '在') && !CJK_PARTICLES.contains(&second) {
                kept.fill(true);
            }
        }
        let mut word = String::new();
        for (c, kept) in chars.into_iter().zip(kept) {
            if kept || !CJK_PARTICLES.contains(&c) {
                word.push(c);
                continue;
            }
            if !word.is_empty() {
                out.push(Some(std::mem::take(&mut word)));
            }
            out.push(None);
        }
        if !word.is_empty() {
            out.push(Some(word));
        }
    }
    out
}

/// How much of the query a page meets. Better first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Tier {
    /// Every term.
    Complete,
    /// More than half of the terms.
    Partial,
    /// Less than that, but some piece of it.
    Near,
}

/// How well a page answers a query.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Score {
    pub(crate) tier: Tier,
    pub(crate) points: f32,
    /// What `rank` multiplies a near match by; below 1 for a table of contents.
    pub(crate) factor: f32,
    /// Which pieces of the query the page has. Filled for `Tier::Near` only.
    found: Vec<bool>,
}

/// Score a page, or `None` when it has nothing of the query.
///
/// `extra` is matched but earns nothing by itself (a document's path).
pub(crate) fn score(
    terms: &[Term],
    title: &Text,
    headings: &Text,
    body: &Text,
    extra: Option<&Text>,
) -> Option<Score> {
    let mut texts = vec![title, body];
    texts.extend(extra);
    let mut matched = 0usize;
    let mut points = 0.0f32;
    for term in terms {
        let hit = term.hit(&texts);
        if hit != Hit::None {
            matched += 1;
        }
        // A page named for the thing you asked about is a better answer than
        // one that mentions it in passing.
        points += if title.contains(&term.exact) {
            80.0
        } else {
            40.0 * term.share_in(title)
        };
        points += if headings.contains(&term.exact) {
            20.0
        } else {
            10.0 * term.share_in(headings)
        };
        points += match hit {
            Hit::Exact => 20.0 + 2.0 * body.count(&term.exact, 5) as f32,
            Hit::Pieces(share) => 12.0 * share,
            Hit::None => 0.0,
        };
    }
    let tier = if matched == terms.len() {
        Tier::Complete
    } else if matched * 2 > terms.len() {
        Tier::Partial
    } else {
        Tier::Near
    };
    let mut found = Vec::new();
    if tier == Tier::Near {
        found = terms
            .iter()
            .flat_map(|term| term.pieces().chain(&term.hints))
            .map(|piece| texts.iter().any(|t| t.has(piece)))
            .collect();
        if !found.contains(&true) {
            return None;
        }
    }
    Some(Score {
        tier,
        points,
        factor: 1.0,
        found,
    })
}

/// Near matches returned at most, and the least of the query one must cover.
const MAX_NEAR: usize = 3;
const MIN_NEAR_COVERAGE: f32 = 0.25;

/// Keep the best tier there is, best page first. `pages` is how many were
/// scored. Returns whether what is left matches only part of the query.
///
/// A question worded unlike its page often shares one telling word with it
/// (`OKR 指什么` / a page called OKR). Returning nothing then reads as "the team
/// has not written this down". So when no page has most of the query, the few
/// closest ones are returned, and marked. Closeness counts rare words for more:
/// sharing `OKR` says something, sharing `申请` does not.
///
/// A table of contents names every subject, so it often is the only page with
/// all of a query. It does not decide the tier: it comes after the pages that
/// have the content, and alone only when there are none.
pub(crate) fn rank<T>(hits: &mut Vec<(Score, T)>, pages: usize) -> bool {
    let (mut contents, mut listings): (Vec<_>, Vec<_>) = std::mem::take(hits)
        .into_iter()
        .partition(|(score, _)| score.factor >= 1.0);
    let partial = rank_tier(&mut contents, pages);
    let Some(best) = contents.first().map(|(score, _)| score.tier) else {
        let partial = rank_tier(&mut listings, pages);
        *hits = listings;
        return partial;
    };
    listings.retain(|(score, _)| score.tier <= best);
    rank_tier(&mut listings, pages);
    contents.append(&mut listings);
    *hits = contents;
    partial
}

fn rank_tier<T>(hits: &mut Vec<(Score, T)>, pages: usize) -> bool {
    let Some(best) = hits.iter().map(|(score, _)| score.tier).min() else {
        return false;
    };
    hits.retain(|(score, _)| score.tier == best);
    if best == Tier::Near {
        let mut seen = vec![0usize; hits[0].0.found.len()];
        for (score, _) in hits.iter() {
            for (n, found) in score.found.iter().enumerate() {
                seen[n] += usize::from(*found);
            }
        }
        // A piece no page has is as likely a pair spanning two words as a real
        // word the vault lacks, so it counts for half.
        let weight: Vec<f32> = seen
            .iter()
            .map(|&n| match n {
                0 => (1.0 + 2.0 * pages as f32).ln() / 2.0,
                n => (1.0 + pages as f32 / n as f32).ln(),
            })
            .collect();
        let total: f32 = weight.iter().sum();
        hits.retain_mut(|(score, _)| {
            let covered: f32 = score
                .found
                .iter()
                .zip(&weight)
                .filter(|(found, _)| **found)
                .map(|(_, w)| w)
                .sum();
            let coverage = covered / total;
            score.points += 100.0 * coverage * score.factor;
            coverage >= MIN_NEAR_COVERAGE
        });
    }
    // Stable, and callers walk pages in path order, so ties stay in it.
    hits.sort_by(|(a, _), (b, _)| b.points.total_cmp(&a.points));
    if best == Tier::Near {
        hits.truncate(MAX_NEAR);
    }
    best != Tier::Complete && !hits.is_empty()
}

/// Where in `body` the query is answered: the spot with the most distinct
/// pieces near each other. Returns the char range of the piece there.
///
/// `skip` chars at the front (frontmatter) are used only when nothing after
/// them matches: `summary:` repeats the page, and has no heading to cite.
pub(crate) fn locate(terms: &[Term], body: &Text, skip: usize) -> Option<(usize, usize)> {
    /// About 160 Chinese characters.
    const NEAR_BYTES: usize = 480;
    const MAX_PER_PIECE: usize = 40;
    let mut needles: Vec<&str> = Vec::new();
    for term in terms {
        if body.contains(&term.exact) {
            needles.push(&term.exact);
        } else {
            needles.extend(term.pieces().map(|piece| match &piece.spaced {
                Some(spaced) if !body.contains(&piece.text) => spaced.as_str(),
                _ => piece.text.as_str(),
            }));
        }
    }
    let from = body.byte_index(skip);
    let spots_in = |base: usize| {
        let mut spots: Vec<(usize, usize)> = Vec::new();
        for (n, needle) in needles.iter().enumerate() {
            spots.extend(
                body.folded[base..]
                    .match_indices(needle)
                    .take(MAX_PER_PIECE)
                    .map(|(at, _)| (base + at, n)),
            );
        }
        spots.sort_unstable();
        spots
    };
    let mut spots = spots_in(from);
    if spots.is_empty() && from > 0 {
        spots = spots_in(0);
    }
    let mut best: Option<(usize, usize, usize)> = None;
    for (i, &(at, n)) in spots.iter().enumerate() {
        let mut near: Vec<usize> = spots[i..]
            .iter()
            .take_while(|(other, _)| other - at <= NEAR_BYTES)
            .map(|(_, n)| *n)
            .collect();
        near.sort_unstable();
        near.dedup();
        if best.is_none_or(|(count, _, _)| near.len() > count) {
            best = Some((near.len(), at, n));
        }
    }
    let (_, at, n) = best?;
    let start = body.char_index(at);
    Some((start, start + needles[n].chars().count()))
}

/// One line of context around `range`, the match wrapped in `open` / `close`.
pub(crate) fn snippet(
    body: &Text,
    range: (usize, usize),
    radius: usize,
    open: &str,
    close: &str,
) -> String {
    let chars = &body.original;
    let (at, end_of_match) = (range.0.min(chars.len()), range.1.min(chars.len()));
    let start = at.saturating_sub(radius);
    let end = (end_of_match + radius).min(chars.len());
    let take = |from: usize, to: usize| -> String {
        chars[from..to]
            .iter()
            .map(|c| if matches!(c, '\n' | '\r') { ' ' } else { *c })
            .collect()
    };
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(take(start, at).trim_start());
    out.push_str(open);
    out.push_str(&take(at, end_of_match));
    out.push_str(close);
    out.push_str(take(end_of_match, end).trim_end());
    if end < chars.len() {
        out.push('…');
    }
    out
}

/// The opening of a page, for a match that is only in its title.
pub(crate) fn opening(body: &Text, skip: usize, len: usize) -> String {
    let chars = &body.original[skip.min(body.original.len())..];
    let end = chars.len().min(len);
    let mut out: String = chars[..end]
        .iter()
        .map(|c| if matches!(c, '\n' | '\r') { ' ' } else { *c })
        .collect();
    out = out.trim().to_string();
    if end < chars.len() {
        out.push('…');
    }
    out
}

/// A slice of `content` that fits `budget`, and what the caller must say about
/// the rest. A page cut short used to come back looking complete.
pub(crate) struct Slice {
    pub(crate) text: String,
    pub(crate) total_chars: usize,
    /// Where to continue, when something was left out.
    pub(crate) next_offset: Option<usize>,
}

pub(crate) fn slice(content: &str, offset: usize, budget: usize) -> Slice {
    let total_chars = content.chars().count();
    let text: String = content.chars().skip(offset).take(budget).collect();
    let end = offset.min(total_chars) + text.chars().count();
    Slice {
        text,
        total_chars,
        next_offset: (end < total_chars).then_some(end),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tier(query: &str, page: &str) -> Option<Tier> {
        let empty = Text::new("");
        score(&parse_query(query), &empty, &empty, &Text::new(page), None).map(|s| s.tier)
    }

    fn hit(query: &str, page: &str) -> bool {
        tier(query, page).is_some_and(|t| t < Tier::Near)
    }

    fn exact(query: &str) -> Vec<String> {
        parse_query(query).into_iter().map(|t| t.exact).collect()
    }

    #[test]
    fn punctuation_inside_a_word_is_part_of_it() {
        assert!(hit("push-outage", "see the push-outage runbook"));
        assert!(hit("v1.2", "release v1.2 notes"));
        assert!(hit("node.js", "needs Node.js 20"));
        assert!(hit("2026-12-01", "updated: 2026-12-01"));
        assert!(hit("c++", "written in C++"));
        assert!(hit("push-outage", "Push outage"), "written apart");
        assert!(!hit("v1.2", "release v1.3 of 2 things"));
        assert!(!hit("2026-12-01", "on 12 pages, 2026, item 01"));
    }

    #[test]
    fn cjk_punctuation_separates_terms_and_trailing_marks_drop() {
        assert_eq!(exact("渠道、支付"), ["渠道", "支付"]);
        assert_eq!(exact("渠道口径？"), ["渠道口径"]);
        assert_eq!(exact("what is outage?"), ["outage"]);
        assert_eq!(exact("ＡＰＩ"), ["api"]);
    }

    #[test]
    fn a_question_finds_the_page_about_its_subject() {
        assert!(hit("年假怎么请", "年假申请：提前三天"));
        assert!(hit("渠道接入流程", "渠道的接入流程如下"));
        assert!(!hit("年假怎么请", "报销需要发票"));
        assert!(!hit("报销标准是多少", "请假标准"));
    }

    #[test]
    fn a_word_is_not_taken_for_a_particle() {
        for (query, page) in [
            ("报销 要求", "报销流程"),
            ("报销要求", "报销流程"),
            ("在职 证明", "收入证明"),
            ("报销 税", "报销流程"),
        ] {
            assert_ne!(tier(query, page), Some(Tier::Complete), "{query}");
        }
        assert_eq!(tier("报销 要求", "报销的要求"), Some(Tier::Complete));
        assert_eq!(tier("报销 税", "报销时税怎么算"), Some(Tier::Complete));
        // Between other words it still is one.
        assert!(hit("年假有几天", "年假共几天"));
        assert!(hit("加班要审批吗", "加班审批"));
    }

    #[test]
    fn a_letter_or_digit_beside_one_character_is_matched_as_written() {
        assert_ne!(tier("B端 定价", "定价见 web 页面"), Some(Tier::Complete));
        assert_ne!(tier("B端 定价", "Web端定价"), Some(Tier::Complete));
        assert_ne!(tier("B端定价", "定价见 web 页面"), Some(Tier::Complete));
        assert_ne!(tier("年假 5天", "年假 15天"), Some(Tier::Complete));
        for page in ["B端定价", "B 端的定价"] {
            assert_eq!(tier("B端 定价", page), Some(Tier::Complete), "{page}");
        }
        assert!(hit("v2接口", "接口 v2 说明"));
        assert_eq!(tier("API层", "the api gateway"), Some(Tier::Near));
    }

    #[test]
    fn a_table_of_contents_does_not_push_out_the_pages_it_lists() {
        let empty = Text::new("");
        let terms = parse_query("入职 报销");
        let ranked = |pages: &[(&str, f32)]| {
            let mut hits: Vec<(Score, usize)> = pages
                .iter()
                .enumerate()
                .filter_map(|(n, (page, factor))| {
                    let mut s = score(&terms, &empty, &empty, &Text::new(page), None)?;
                    s.factor = *factor;
                    Some((s, n))
                })
                .collect();
            let partial = rank(&mut hits, pages.len());
            (
                hits.into_iter().map(|(_, n)| n).collect::<Vec<_>>(),
                partial,
            )
        };
        let toc = ("入职 报销", 0.4);
        let (order, partial) = ranked(&[toc, ("入职", 1.0), ("报销", 1.0)]);
        assert_eq!(order, [1, 2, 0]);
        assert!(partial);
        assert_eq!(ranked(&[toc, ("入职和报销", 1.0)]), (vec![1, 0], false));
        assert_eq!(ranked(&[toc]), (vec![0], false));
    }

    #[test]
    fn a_query_of_only_question_words_is_searched_as_typed() {
        assert_eq!(exact("怎么"), ["怎么"]);
        assert_eq!(exact("怎么 请假"), ["请假"]);
    }

    #[test]
    fn more_than_half_the_terms_is_partial_and_half_is_only_near() {
        assert_eq!(tier("alpha beta", "alpha beta"), Some(Tier::Complete));
        assert_eq!(tier("alpha beta gamma", "alpha beta"), Some(Tier::Partial));
        assert_eq!(tier("alpha beta", "alpha"), Some(Tier::Near));
        assert_eq!(tier("alpha beta", "gamma"), None);
    }

    /// Page numbers left after ranking, and the partial flag.
    fn ranked(query: &str, pages: &[&str]) -> (Vec<usize>, bool) {
        let empty = Text::new("");
        let terms = parse_query(query);
        let mut hits: Vec<(Score, usize)> = pages
            .iter()
            .enumerate()
            .filter_map(|(n, page)| {
                score(&terms, &empty, &empty, &Text::new(page), None).map(|s| (s, n))
            })
            .collect();
        let partial = rank(&mut hits, pages.len());
        (hits.into_iter().map(|(_, n)| n).collect(), partial)
    }

    #[test]
    fn the_closest_pages_stand_in_only_when_none_match() {
        // `alpha` is on one page, `beta` on most: sharing it says less.
        let pages = ["beta", "beta", "alpha", "beta", "beta"];
        let (order, partial) = ranked("alpha beta", &pages);
        assert_eq!(order[0], 2);
        assert!(order.len() <= MAX_NEAR && partial);
        assert_eq!(
            ranked("alpha beta", &["beta", "alpha beta"]),
            (vec![1], false)
        );
        assert_eq!(ranked("alpha", &["beta"]), (vec![], false));
        // One common word out of many is not close.
        let long = "beta one two three four five six seven eight nine ten eleven";
        assert_eq!(ranked(long, &pages).0, Vec::<usize>::new());
    }

    #[test]
    fn locate_prefers_the_spot_that_answers_most_and_skips_frontmatter() {
        let page = "summary: 年假\n年假是福利。\n".to_string()
            + &"无关内容".repeat(200)
            + "\n年假申请要提前三天";
        let body = Text::new(&page);
        let (start, _) = locate(&parse_query("年假 提前"), &body, 12).unwrap();
        assert!(start > 500, "got {start}");
        let (start, _) = locate(&parse_query("summary"), &body, 12).unwrap();
        assert_eq!(start, 0, "falls back to the skipped part");
    }

    #[test]
    fn slices_say_where_to_continue() {
        let s = slice("一二三四五", 0, 2);
        assert_eq!(
            (s.text.as_str(), s.total_chars, s.next_offset),
            ("一二", 5, Some(2))
        );
        let s = slice("一二三四五", 3, 9);
        assert_eq!((s.text.as_str(), s.next_offset), ("四五", None));
        assert_eq!(slice("一二", 9, 5).text, "");
    }
}
