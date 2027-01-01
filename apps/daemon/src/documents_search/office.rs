//! Text of Word, Excel and PowerPoint files (zip + XML).
//!
//! What an agent quotes comes from here, so the layout that carries meaning is
//! kept: a paragraph or a table row is a line, and cells are set apart by ` | `.

use std::io::{Cursor, Read};

use chrono::{Duration, NaiveDate};
use zip::ZipArchive;

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

const CELL: &str = " | ";
/// Empty cells written out so a value stays under its heading. A stray cell
/// far to the right must not add thousands of them.
const MAX_CELL_GAP: usize = 32;
/// Most of one zip entry that is unpacked. A few megabytes can unpack to many
/// gigabytes, and anyone on the team can upload such a file.
pub(super) const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
/// Text worth collecting: past the cap on what is stored, in bytes, whatever
/// the characters.
const ENOUGH_BYTES: usize = super::MAX_BODY_CHARS * 4 + 1;

pub(super) fn docx_text(archive: &mut Archive) -> String {
    read_part(archive, "word/document.xml")
        .map(|xml| flow_text(&xml))
        .unwrap_or_default()
}

pub(super) fn pptx_text(archive: &mut Archive) -> String {
    parts_text(archive, "ppt/slides/slide", flow_text).join("\n")
}

/// Text of each `<prefix>N.xml`, until there is more than will be stored.
fn parts_text(
    archive: &mut Archive,
    prefix: &str,
    text_of: impl Fn(&str) -> String,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut bytes = 0usize;
    for name in numbered_parts(archive, prefix) {
        if bytes >= ENOUGH_BYTES {
            break;
        }
        let Some(xml) = read_part(archive, &name) else {
            continue;
        };
        let text = text_of(&xml);
        bytes += text.len();
        out.push(text);
    }
    out
}

pub(super) fn xlsx_text(archive: &mut Archive) -> String {
    let shared = read_part(archive, "xl/sharedStrings.xml")
        .map(|xml| shared_strings(&xml))
        .unwrap_or_default();
    let dates = read_part(archive, "xl/styles.xml")
        .map(|xml| date_styles(&xml))
        .unwrap_or_default();
    let from_1904 = read_part(archive, "xl/workbook.xml").is_some_and(|xml| uses_1904(&xml));
    let mut sheets = parts_text(archive, "xl/worksheets/sheet", |xml| {
        sheet_text(xml, &shared, &dates, from_1904)
    });
    sheets.retain(|text| !text.is_empty());
    if sheets.is_empty() {
        return shared.join("\n");
    }
    sheets.join("\n")
}

fn read_part(archive: &mut Archive, name: &str) -> Option<String> {
    read_capped(archive, name, MAX_PART_BYTES)
}

fn read_capped(archive: &mut Archive, name: &str, cap: u64) -> Option<String> {
    let mut bytes = Vec::new();
    archive
        .by_name(name)
        .ok()?
        .take(cap)
        .read_to_end(&mut bytes)
        .ok()?;
    // The cap can fall inside a character.
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// `<prefix>1.xml`, `<prefix>2.xml`, … `<prefix>10.xml` in that order.
fn numbered_parts(archive: &mut Archive, prefix: &str) -> Vec<String> {
    let mut parts: Vec<(u32, String)> = (0..archive.len())
        .filter_map(|i| {
            let file = archive.by_index(i).ok()?;
            let name = file.name().ok()?.into_owned();
            let number = name.strip_prefix(prefix)?.strip_suffix(".xml")?;
            let number = number.parse().ok()?;
            Some((number, name))
        })
        .collect();
    parts.sort();
    parts.into_iter().map(|(_, name)| name).collect()
}

enum Xml<'a> {
    Open {
        name: &'a str,
        attrs: &'a str,
        empty: bool,
    },
    Close(&'a str),
    Text(&'a str),
    CData(&'a str),
}

/// Tags and text in order. Names come without their namespace prefix.
struct Reader<'a> {
    rest: &'a str,
}

impl<'a> Reader<'a> {
    fn new(xml: &'a str) -> Self {
        Self { rest: xml }
    }

    fn until(&mut self, from: usize, end: &str) -> &'a str {
        let rest = &self.rest[from..];
        match rest.find(end) {
            Some(at) => {
                self.rest = &rest[at + end.len()..];
                &rest[..at]
            }
            None => {
                self.rest = "";
                rest
            }
        }
    }

    /// Skip to the end of an element just opened.
    fn skip_element(&mut self, element: &str) {
        let mut depth = 1;
        while depth > 0 {
            match self.next() {
                Some(Xml::Open { name, empty, .. }) if name == element && !empty => depth += 1,
                Some(Xml::Close(name)) if name == element => depth -= 1,
                None => return,
                _ => {}
            }
        }
    }
}

impl<'a> Iterator for Reader<'a> {
    type Item = Xml<'a>;

    fn next(&mut self) -> Option<Xml<'a>> {
        loop {
            if self.rest.is_empty() {
                return None;
            }
            if !self.rest.starts_with('<') {
                let end = self.rest.find('<').unwrap_or(self.rest.len());
                let (text, rest) = self.rest.split_at(end);
                self.rest = rest;
                return Some(Xml::Text(text));
            }
            if self.rest.starts_with("<!--") {
                self.until(4, "-->");
                continue;
            }
            if self.rest.starts_with("<![CDATA[") {
                return Some(Xml::CData(self.until(9, "]]>")));
            }
            if self.rest.starts_with("<!") || self.rest.starts_with("<?") {
                self.until(2, ">");
                continue;
            }
            // `>` is allowed inside a quoted attribute.
            let mut quote = None;
            let end = self.rest.char_indices().find_map(|(at, c)| match quote {
                Some(open) => {
                    if c == open {
                        quote = None;
                    }
                    None
                }
                None if c == '>' => Some(at),
                None => {
                    if c == '"' || c == '\'' {
                        quote = Some(c);
                    }
                    None
                }
            })?;
            let tag = &self.rest[1..end];
            self.rest = &self.rest[end + 1..];
            if let Some(name) = tag.strip_prefix('/') {
                return Some(Xml::Close(local_name(name.trim())));
            }
            let (tag, empty) = match tag.strip_suffix('/') {
                Some(tag) => (tag, true),
                None => (tag, false),
            };
            let (name, attrs) = tag
                .split_once(|c: char| c.is_whitespace())
                .unwrap_or((tag, ""));
            return Some(Xml::Open {
                name: local_name(name),
                attrs,
                empty,
            });
        }
    }
}

fn local_name(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

fn attr(attrs: &str, wanted: &str) -> Option<String> {
    let mut rest = attrs;
    loop {
        let (name, after) = rest.split_once('=')?;
        let after = after.trim_start();
        let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        let (value, next) = after[1..].split_once(quote)?;
        if name.trim() == wanted {
            return Some(unescape(value));
        }
        rest = next;
    }
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let decoded = rest.find(';').and_then(|end| {
            let c = match &rest[1..end] {
                "amp" => '&',
                "lt" => '<',
                "gt" => '>',
                "quot" => '"',
                "apos" => '\'',
                entity => {
                    let code = entity.strip_prefix('#')?;
                    let code = match code.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                        None => code.parse().ok()?,
                    };
                    char::from_u32(code)?
                }
            };
            Some((c, end + 1))
        });
        let (c, len) = decoded.unwrap_or(('&', 1));
        out.push(c);
        rest = &rest[len..];
    }
    out.push_str(rest);
    out
}

/// Text of a Word body or a slide.
fn flow_text(xml: &str) -> String {
    let mut out = String::new();
    let mut reader = Reader::new(xml);
    let mut in_text = false;
    let mut runs = 0usize;
    // Where each open table cell starts in `out`.
    let mut cells: Vec<usize> = Vec::new();
    fn new_line(out: &mut String, cells: &[usize]) {
        if !cells.is_empty() {
            // A row stays on one line.
            if !out.ends_with(' ') {
                out.push(' ');
            }
        } else if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
    }
    while let Some(event) = reader.next() {
        match event {
            // The same text box again, for programs that cannot draw the first.
            Xml::Open {
                name: "Fallback",
                empty: false,
                ..
            } => reader.skip_element("Fallback"),
            Xml::Open { name, empty, .. } => match name {
                "t" => in_text = !empty,
                "r" if !empty => runs += 1,
                "tc" if !empty => cells.push(out.len()),
                // Outside a run `tab` is a tab stop.
                "tab" if runs > 0 => out.push('\t'),
                "br" | "cr" => new_line(&mut out, &cells),
                _ => {}
            },
            Xml::Close(name) => match name {
                "t" => in_text = false,
                "r" => runs = runs.saturating_sub(1),
                "p" => new_line(&mut out, &cells),
                "tc" => {
                    let start = cells.pop().unwrap_or(0);
                    out.truncate(out.trim_end_matches(' ').len().max(start));
                    out.push_str(CELL);
                }
                "tr" => {
                    if let Some(row) = out.strip_suffix(CELL) {
                        out.truncate(row.len());
                    }
                    new_line(&mut out, &cells);
                }
                _ => {}
            },
            Xml::Text(text) if in_text => out.push_str(&unescape(text)),
            Xml::CData(text) if in_text => out.push_str(text),
            _ => {}
        }
    }
    out.trim_end().to_string()
}

fn shared_strings(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut reader = Reader::new(xml);
    let mut in_text = false;
    while let Some(event) = reader.next() {
        match event {
            // Reading aids above the characters (furigana, pinyin).
            Xml::Open {
                name: "rPh",
                empty: false,
                ..
            } => reader.skip_element("rPh"),
            Xml::Open { name: "si", .. } => out.push(String::new()),
            Xml::Open {
                name: "t", empty, ..
            } => in_text = !empty,
            Xml::Close("t") => in_text = false,
            Xml::Text(text) if in_text => {
                if let Some(last) = out.last_mut() {
                    last.push_str(&unescape(text));
                }
            }
            Xml::CData(text) if in_text => {
                if let Some(last) = out.last_mut() {
                    last.push_str(text);
                }
            }
            _ => {}
        }
    }
    out
}

/// For each cell style, whether it shows its number as a date or a time.
fn date_styles(xml: &str) -> Vec<bool> {
    let mut custom = std::collections::HashMap::new();
    let mut out = Vec::new();
    let mut in_cell_styles = false;
    for event in Reader::new(xml) {
        match event {
            Xml::Open {
                name: "numFmt",
                attrs,
                ..
            } => {
                if let (Some(id), Some(code)) = (attr(attrs, "numFmtId"), attr(attrs, "formatCode"))
                {
                    custom.insert(id, is_date_format(&code));
                }
            }
            Xml::Open {
                name: "cellXfs", ..
            } => in_cell_styles = true,
            Xml::Close("cellXfs") => in_cell_styles = false,
            Xml::Open {
                name: "xf", attrs, ..
            } if in_cell_styles => {
                let id = attr(attrs, "numFmtId").unwrap_or_default();
                out.push(custom.get(&id).copied().unwrap_or_else(|| {
                    matches!(id.parse::<u32>(), Ok(14..=22 | 27..=36 | 45 | 47 | 50..=58))
                }));
            }
            _ => {}
        }
    }
    out
}

fn is_date_format(code: &str) -> bool {
    let mut chars = code.chars();
    let mut date = false;
    while let Some(c) = chars.next() {
        match c.to_ascii_lowercase() {
            '"' => {
                chars.by_ref().find(|c| *c == '"');
            }
            '\\' | '_' | '*' => {
                chars.next();
            }
            '[' => {
                let inside: String = chars.by_ref().take_while(|c| *c != ']').collect();
                // `[h]:mm` counts hours; it is not a time of day.
                if matches!(
                    inside.to_ascii_lowercase().as_str(),
                    "h" | "hh" | "m" | "mm" | "s"
                ) {
                    return false;
                }
            }
            'y' | 'm' | 'd' | 'h' | 's' => date = true,
            _ => {}
        }
    }
    date
}

fn uses_1904(xml: &str) -> bool {
    Reader::new(xml).any(|event| {
        matches!(event, Xml::Open { name: "workbookPr", attrs, .. }
            if matches!(attr(attrs, "date1904").as_deref(), Some("1" | "true")))
    })
}

fn sheet_text(xml: &str, shared: &[String], dates: &[bool], from_1904: bool) -> String {
    let mut out = String::new();
    let mut row: Vec<String> = Vec::new();
    let mut reader = Reader::new(xml);
    let mut kind = String::new();
    let mut is_date = false;
    let mut column = 0usize;
    let mut value = String::new();
    let mut in_value = false;
    while let Some(event) = reader.next() {
        match event {
            Xml::Open {
                name: "rPh",
                empty: false,
                ..
            } => reader.skip_element("rPh"),
            Xml::Open { name: "row", .. } => row.clear(),
            Xml::Open {
                name: "c",
                attrs,
                empty: false,
            } => {
                kind = attr(attrs, "t").unwrap_or_default();
                is_date = attr(attrs, "s")
                    .and_then(|s| s.parse::<usize>().ok())
                    .and_then(|s| dates.get(s).copied())
                    .unwrap_or(false);
                column = attr(attrs, "r")
                    .and_then(|r| column_of(&r))
                    .unwrap_or(row.len());
                value.clear();
            }
            Xml::Open {
                name: "v" | "t",
                empty,
                ..
            } => in_value = !empty,
            Xml::Close("v" | "t") => in_value = false,
            Xml::Text(text) if in_value => value.push_str(&unescape(text)),
            Xml::CData(text) if in_value => value.push_str(text),
            Xml::Close("c") => {
                let shown = cell_value(&kind, &value, shared, is_date, from_1904);
                if !shown.is_empty() {
                    let gap = column.saturating_sub(row.len());
                    if gap <= MAX_CELL_GAP {
                        row.resize(row.len() + gap, String::new());
                    }
                    row.push(shown);
                }
            }
            Xml::Close("row") if !row.is_empty() => {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&row.join(CELL));
                row.clear();
            }
            _ => {}
        }
    }
    out
}

fn cell_value(
    kind: &str,
    value: &str,
    shared: &[String],
    is_date: bool,
    from_1904: bool,
) -> String {
    let shown = match kind {
        "s" => value
            .trim()
            .parse::<usize>()
            .ok()
            .and_then(|n| shared.get(n).cloned())
            .unwrap_or_default(),
        "b" => if value.trim() == "1" { "TRUE" } else { "FALSE" }.to_string(),
        "" | "n" if is_date => value
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(|serial| date_text(serial, from_1904))
            .unwrap_or_else(|| value.to_string()),
        _ => value.to_string(),
    };
    // A line break inside a cell must not look like a new row.
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Zero-based column of a cell reference: `B7` is 1.
fn column_of(reference: &str) -> Option<usize> {
    let mut column = 0usize;
    for c in reference.chars().take_while(char::is_ascii_alphabetic) {
        let n = c.to_ascii_uppercase() as usize - 'A' as usize + 1;
        column = column.checked_mul(26)?.checked_add(n)?;
    }
    column.checked_sub(1)
}

/// Excel stores a date as days since its epoch, the time as the fraction.
fn date_text(serial: f64, from_1904: bool) -> Option<String> {
    if !(0.0..2_958_466.0).contains(&serial) {
        return None;
    }
    let epoch = if from_1904 {
        NaiveDate::from_ymd_opt(1904, 1, 1)?
    } else {
        NaiveDate::from_ymd_opt(1899, 12, 30)?
    };
    let minutes = (serial * 1440.0).round() as i64;
    let at = epoch.and_hms_opt(0, 0, 0)? + Duration::minutes(minutes);
    let format = match (serial < 1.0, minutes % 1440) {
        (true, _) => "%H:%M",
        (false, 0) => "%Y-%m-%d",
        (false, _) => "%Y-%m-%d %H:%M",
    };
    Some(at.format(format).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_is_unpacked_only_up_to_the_cap() {
        use std::io::Write;
        let mut buf = Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut buf);
        zip.start_file("a.xml", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all("标准".repeat(100).as_bytes()).unwrap();
        zip.finish().unwrap();
        let bytes = buf.into_inner();
        let mut archive = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let got = read_capped(&mut archive, "a.xml", 7).unwrap();
        assert!(got.starts_with("标准") && got.chars().count() == 3, "{got}");
    }

    #[test]
    fn a_word_table_reads_as_rows_without_markup() {
        let text = flow_text(
            "<w:document><w:body><w:p><w:pPr><w:tabs><w:tab w:val=\"left\"/></w:tabs></w:pPr>\
             <w:r><w:t>前言</w:t></w:r></w:p>\
             <w:tbl><w:tblPr><w:tblW w:w=\"5000\" w:type=\"pct\"/></w:tblPr>\
             <w:tr><w:trPr/><w:tc><w:tcPr/><w:p><w:r><w:t>住宿上限</w:t></w:r></w:p></w:tc>\
             <w:tc><w:p><w:r><w:t>500</w:t></w:r><w:r><w:t xml:space=\"preserve\">元 &amp; 税</w:t></w:r></w:p></w:tc></w:tr>\
             <w:tr><w:tc><w:p><w:r><w:t>餐补</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>\
             <w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>",
        );
        assert_eq!(text, "前言\n住宿上限 | 500元 & 税\n餐补 | \n第二段");
    }

    #[test]
    fn a_text_box_is_read_once() {
        let text = flow_text(
            "<w:p><mc:AlternateContent><mc:Choice><w:t>框</w:t></mc:Choice>\
             <mc:Fallback><w:t>框</w:t></mc:Fallback></mc:AlternateContent></w:p>",
        );
        assert_eq!(text, "框");
    }

    #[test]
    fn a_sheet_keeps_numbers_dates_and_columns() {
        let shared = shared_strings(
            "<sst><si><t>部门</t></si><si><t>预算</t></si>\
             <si><r><t>市场</t></r><r><t>部</t></r><rPh><t>shichang</t></rPh></si></sst>",
        );
        let dates = date_styles(
            "<styleSheet><numFmts><numFmt numFmtId=\"164\" formatCode=\"yyyy&quot;年&quot;m\"/></numFmts>\
             <cellStyleXfs><xf numFmtId=\"14\"/></cellStyleXfs>\
             <cellXfs><xf numFmtId=\"0\"/><xf numFmtId=\"14\"/><xf numFmtId=\"164\"/></cellXfs></styleSheet>",
        );
        assert_eq!(dates, [false, true, true]);
        let text = sheet_text(
            "<sheetData><row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c></row>\
             <row r=\"2\"><c r=\"A2\" t=\"s\"><v>2</v></c><c r=\"B2\"><f>SUM(C1)</f><v>120000</v></c>\
             <c r=\"C2\" s=\"1\"><v>45292</v></c><c r=\"D2\" s=\"0\"/></row>\
             <row r=\"3\"><c r=\"B3\" t=\"inlineStr\"><is><t>待定</t></is></c>\
             <c r=\"XFD3\" t=\"b\"><v>1</v></c></row></sheetData>",
            &shared,
            &dates,
            false,
        );
        assert_eq!(
            text,
            "部门 | 预算\n市场部 | 120000 | 2024-01-01\n | 待定 | TRUE"
        );
    }

    #[test]
    fn number_formats_with_and_without_dates() {
        assert!(is_date_format("yyyy-mm-dd"));
        assert!(is_date_format("[$-804]h:mm"));
        for code in ["0.00%", "#,##0\"days\"", "[Red]0", "[h]:mm", "General"] {
            assert!(!is_date_format(code), "{code}");
        }
        assert_eq!(date_text(45292.5, false).unwrap(), "2024-01-01 12:00");
        assert_eq!(date_text(0.25, false).unwrap(), "06:00");
    }

    #[test]
    fn entities_are_decoded_once() {
        assert_eq!(unescape("&amp;lt; &#20013;&#x56FD; A&B"), "&lt; 中国 A&B");
    }
}
