//! Text extraction for 资料库 search.
//!
//! Plain-text formats are read as UTF-8. Office files are zip+xml, same idea as
//! the wiki maintainer's extractors. PDF text goes through each font's ToUnicode
//! map; a file too damaged to parse falls back to a scan for literal strings. Formats with no extractor still enter
//! the index by filename so a lazy or binary file remains findable.

use std::io::{Cursor, Read};

use flate2::read::ZlibDecoder;
use zip::ZipArchive;

use super::office;

/// Bytes larger than this are indexed by filename only.
pub const MAX_EXTRACT_BYTES: u64 = 12 * 1024 * 1024;
/// Cap stored body so one huge CSV cannot dominate the index file.
pub const MAX_BODY_CHARS: usize = 200_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extracted {
    pub body: String,
    pub extractor: &'static str,
    /// The file has more text than `body` does.
    pub truncated: bool,
    /// PDF pages with text that could not be read.
    pub unread_pages: usize,
}

impl Extracted {
    fn empty(extractor: &'static str) -> Self {
        Self::new("", extractor)
    }

    fn new(text: &str, extractor: &'static str) -> Self {
        let (body, truncated) = clip_body(text);
        Self {
            body,
            extractor,
            truncated,
            unread_pages: 0,
        }
    }
}

pub fn extract_bytes(path: &str, bytes: &[u8]) -> Extracted {
    let ext = extension(path);
    match ext.as_str() {
        "pdf" => extract_pdf(bytes),
        "docx" | "docm" => extract_office_zip(bytes, OfficeKind::Docx),
        "xlsx" | "xlsm" => extract_office_zip(bytes, OfficeKind::Xlsx),
        "pptx" | "pptm" => extract_office_zip(bytes, OfficeKind::Pptx),
        "doc" | "xls" | "ppt" if looks_like_zip(bytes) => {
            // Some ".doc" uploads are actually OOXML packages.
            if ext == "doc" {
                extract_office_zip(bytes, OfficeKind::Docx)
            } else if ext == "xls" {
                extract_office_zip(bytes, OfficeKind::Xlsx)
            } else {
                extract_office_zip(bytes, OfficeKind::Pptx)
            }
        }
        _ if is_text_extension(&ext) || looks_like_text(bytes) => extract_text(bytes),
        _ => Extracted::empty("filename"),
    }
}

pub fn is_text_extension(ext: &str) -> bool {
    matches!(
        ext,
        "md" | "markdown"
            | "txt"
            | "csv"
            | "tsv"
            | "json"
            | "jsonl"
            | "yaml"
            | "yml"
            | "xml"
            | "html"
            | "htm"
            | "toml"
            | "rs"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cs"
            | "css"
            | "scss"
            | "less"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "log"
            | "ini"
            | "cfg"
            | "conf"
            | "rst"
            | "org"
            | "tex"
            | "rtf"
            | "svg"
    )
}

fn extension(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn looks_like_zip(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes[0] == b'P' && bytes[1] == b'K'
}

fn looks_like_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let sample = &bytes[..bytes.len().min(512)];
    if sample.contains(&0) {
        return false;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => true,
        // The cut at 512 can fall inside a character.
        Err(e) => e.error_len().is_none() && bytes.len() > sample.len(),
    }
}

/// The text of a text file, or `None` when it is not text.
///
/// UTF-8 first, and UTF-16 by its byte-order mark. What is left is read as
/// GB18030, a superset of the GBK that Excel and Notepad on Chinese Windows
/// save, and refused if it does not fit.
pub fn decode_text(bytes: &[u8]) -> Option<String> {
    if let Some((encoding, mark)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding
            .decode_without_bom_handling_and_without_replacement(&bytes[mark..])
            .map(|text| text.into_owned());
    }
    if bytes.contains(&0) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.to_string());
    }
    encoding_rs::GB18030
        .decode_without_bom_handling_and_without_replacement(bytes)
        .map(|text| text.into_owned())
}

fn extract_text(bytes: &[u8]) -> Extracted {
    match decode_text(bytes) {
        Some(text) => Extracted::new(&text, "utf8"),
        None => Extracted::new(&String::from_utf8_lossy(bytes), "utf8"),
    }
}

/// The text up to the cap, and whether that left any out.
fn clip_body(text: &str) -> (String, bool) {
    let mut out = String::new();
    for (i, ch) in text.chars().enumerate() {
        if i >= MAX_BODY_CHARS {
            return (out, true);
        }
        if ch == '\0' {
            continue;
        }
        out.push(ch);
    }
    (out, false)
}

#[derive(Clone, Copy)]
enum OfficeKind {
    Docx,
    Xlsx,
    Pptx,
}

fn extract_office_zip(bytes: &[u8], kind: OfficeKind) -> Extracted {
    let extractor = match kind {
        OfficeKind::Docx => "office-docx",
        OfficeKind::Xlsx => "office-xlsx",
        OfficeKind::Pptx => "office-pptx",
    };
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return Extracted::empty(extractor);
    };
    let body = match kind {
        OfficeKind::Docx => office::docx_text(&mut archive),
        OfficeKind::Xlsx => office::xlsx_text(&mut archive),
        OfficeKind::Pptx => office::pptx_text(&mut archive),
    };
    Extracted::new(&body, extractor)
}

fn extract_pdf(bytes: &[u8]) -> Extracted {
    if bytes.windows(8).any(|w| w == b"/Encrypt") {
        return Extracted::empty("pdf-encrypted");
    }
    let pdf = |text: &str| {
        let extractor = if text.trim().is_empty() {
            "pdf-empty"
        } else {
            "pdf-text"
        };
        Extracted::new(text, extractor)
    };
    if let Some(layer) = pdf_text_layer(bytes) {
        let mut out = pdf(layer.text.trim());
        out.truncated |= layer.stopped_early;
        out.unread_pages = layer.unread_pages;
        return out;
    }
    let mut chunks = Vec::new();
    collect_pdf_strings(bytes, &mut chunks);
    for stream in pdf_streams(bytes) {
        collect_pdf_strings(&stream, &mut chunks);
    }
    pdf(&chunks.join(" "))
}

struct TextLayer {
    text: String,
    unread_pages: usize,
    /// Pages after the cap were not opened.
    stopped_early: bool,
}

/// Text of every page, or `None` when the file does not parse as a PDF.
///
/// An empty string means it parsed and has no text layer (a scan). That must
/// not fall through to the literal scan, which would return the document's
/// metadata, or raw glyph ids, as if they were its content.
fn pdf_text_layer(bytes: &[u8]) -> Option<TextLayer> {
    // The input is whatever someone uploaded. A parser bug on one file must not
    // take the search down with it.
    std::panic::catch_unwind(|| {
        let doc = lopdf::Document::load_mem(bytes).ok()?;
        let pages = doc.get_pages();
        if pages.is_empty() {
            return None;
        }
        let mut layer = TextLayer {
            text: String::new(),
            unread_pages: 0,
            stopped_early: false,
        };
        let mut chars = 0usize;
        for number in pages.keys() {
            if chars >= MAX_BODY_CHARS {
                layer.stopped_early = true;
                break;
            }
            // One font lopdf cannot map (a header, often) fails its own chunks.
            // The rest of the page is still good.
            let mut unread = false;
            for chunk in doc.extract_text_chunks(&[*number]) {
                match chunk {
                    Ok(text) => {
                        chars += text.chars().count();
                        layer.text.push_str(&text);
                    }
                    Err(_) => unread = true,
                }
            }
            layer.unread_pages += usize::from(unread);
            layer.text.push('\n');
        }
        Some(layer)
    })
    .ok()
    .flatten()
}

fn pdf_streams(bytes: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(rel) = find_from(bytes, i, b"stream") {
        let mut start = rel + 6;
        if bytes.get(start) == Some(&b'\r') {
            start += 1;
        }
        if bytes.get(start) == Some(&b'\n') {
            start += 1;
        }
        let Some(end_rel) = find_from(bytes, start, b"endstream") else {
            break;
        };
        let raw = &bytes[start..end_rel];
        if let Some(inflated) = inflate_pdf_stream(raw) {
            out.push(inflated);
        } else {
            out.push(raw.to_vec());
        }
        i = end_rel + 9;
        if out.len() > 200 {
            break;
        }
    }
    out
}

fn inflate_pdf_stream(raw: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = ZlibDecoder::new(raw).take(office::MAX_PART_BYTES);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).ok()?;
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn collect_pdf_strings(bytes: &[u8], out: &mut Vec<String>) {
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            if let Some((text, next)) = read_pdf_literal(bytes, i + 1) {
                if looks_like_human_text(&text) {
                    out.push(text);
                }
                i = next;
                continue;
            }
        }
        i += 1;
    }
}

fn read_pdf_literal(bytes: &[u8], mut i: usize) -> Option<(String, usize)> {
    let mut raw = Vec::new();
    let mut depth = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() => {
                raw.push(bytes[i + 1]);
                i += 2;
            }
            b'(' => {
                depth += 1;
                raw.push(b'(');
                i += 1;
            }
            b')' => {
                depth -= 1;
                i += 1;
                if depth == 0 {
                    let text = String::from_utf8_lossy(&raw).into_owned();
                    return Some((text, i));
                }
                raw.push(b')');
            }
            b => {
                raw.push(b);
                i += 1;
            }
        }
        if raw.len() > 8_000 {
            return None;
        }
    }
    None
}

fn looks_like_human_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.len() < 2 {
        return false;
    }
    trimmed.chars().any(|c| c.is_alphanumeric())
}

fn find_from(hay: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    hay[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    #[test]
    fn utf8_markdown_is_extracted() {
        let got = extract_bytes("documents/手册/leave.md", "请假需要提前三天申请".as_bytes());
        assert_eq!(got.extractor, "utf8");
        assert!(got.body.contains("请假"));
    }

    #[test]
    fn text_saved_by_chinese_windows_is_read() {
        let (gbk, _, _) = encoding_rs::GBK.encode("姓名,部门\n张三,财务");
        let got = extract_bytes("documents/hr/名单.csv", &gbk);
        assert_eq!(got.body, "姓名,部门\n张三,财务");

        let utf16: Vec<u8> = "\u{feff}差旅标准"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(decode_text(&utf16).as_deref(), Some("差旅标准"));
        assert_eq!(decode_text("\u{feff}# 标题".as_bytes()).as_deref(), Some("# 标题"));
        assert_eq!(decode_text(b"\x00\x01binary"), None);
        assert_eq!(decode_text(&[0xff, 0xff, 0x20]), None);
    }

    /// The first 512 bytes end inside a three-byte character.
    #[test]
    fn text_without_a_known_extension_is_recognised_past_a_split_character() {
        let got = extract_bytes("documents/会议纪要", "结论".repeat(200).as_bytes());
        assert_eq!(got.extractor, "utf8");
    }

    #[test]
    fn binary_without_extractor_is_filename_only() {
        let got = extract_bytes("documents/photo.png", &[0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
        assert_eq!(got.extractor, "filename");
        assert!(got.body.is_empty());
    }

    #[test]
    fn docx_reads_document_xml() {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut buf);
            zip.start_file("word/document.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(
                r#"<w:document><w:p><w:r><w:t>年假余额 12 天</w:t></w:r></w:p></w:document>"#
                    .as_bytes(),
            )
            .unwrap();
            zip.finish().unwrap();
        }
        let got = extract_bytes("documents/hr/leave.docx", buf.get_ref());
        assert_eq!(got.extractor, "office-docx");
        assert!(got.body.contains("年假余额"));
    }

    #[test]
    fn pdf_literal_strings_are_extracted() {
        let pdf = b"%PDF-1.1\nBT /F1 12 Tf (payroll calendar) Tj ET\n";
        let got = extract_bytes("documents/finance/pay.pdf", pdf);
        assert_eq!(got.extractor, "pdf-text");
        assert!(got.body.contains("payroll calendar"));
    }

    /// A one-page PDF whose text is glyph ids, the way every Chinese PDF
    /// exporter writes it.
    fn cid_pdf(content: &str, to_unicode: &str) -> Vec<u8> {
        let stream = |s: &str| format!("<< /Length {} >>\nstream\n{s}\nendstream", s.len());
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R \
             /Resources << /Font << /F1 5 0 R /F2 9 0 R >> >> >>"
                .to_string(),
            stream(content),
            "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H \
             /DescendantFonts [7 0 R] /ToUnicode 6 0 R >>"
                .to_string(),
            stream(to_unicode),
            "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /CIDSystemInfo \
             << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>"
                .to_string(),
            "<< /Producer (Secret Producer) >>".to_string(),
            // No ToUnicode, and an encoding lopdf has no table for.
            "<< /Type /Font /Subtype /Type0 /BaseFont /Y /Encoding /GBK-EUC-H \
             /DescendantFonts [7 0 R] >>"
                .to_string(),
        ];
        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
        }
        let xref = pdf.len();
        pdf.push_str(&format!(
            "xref\n0 {}\n0000000000 65535 f \n",
            objects.len() + 1
        ));
        for offset in offsets {
            pdf.push_str(&format!("{offset:010} 00000 n \n"));
        }
        pdf.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R /Info 8 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        ));
        pdf.into_bytes()
    }

    const CMAP: &str = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
        /CMapName /X def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\n\
        endcodespacerange\n4 beginbfchar\n<0001> <5DEE>\n<0002> <65C5>\n<0003> <62A5>\n\
        <0004> <9500>\nendbfchar\nendcmap\n\
        CMapName currentdict /CMap defineresource pop\nend\nend\n";

    #[test]
    fn a_chinese_pdf_is_read_through_its_font_map() {
        let pdf = cid_pdf("BT /F1 12 Tf 10 100 Td <0001000200030004> Tj ET", CMAP);
        let got = extract_bytes("documents/finance/travel.pdf", &pdf);
        assert_eq!(got.extractor, "pdf-text");
        assert!(got.body.contains("差旅报销"), "{:?}", got.body);
        assert_eq!((got.truncated, got.unread_pages), (false, 0));
    }

    #[test]
    fn one_unreadable_font_does_not_lose_the_page() {
        let pdf = cid_pdf(
            "BT /F2 9 Tf <B2EEC2C3> Tj ET BT /F1 12 Tf <0001000200030004> Tj ET",
            CMAP,
        );
        let got = extract_bytes("documents/finance/travel.pdf", &pdf);
        assert!(got.body.contains("差旅报销"), "{:?}", got.body);
        assert_eq!(got.unread_pages, 1);
    }

    #[test]
    fn a_body_over_the_cap_is_marked() {
        let long = "字".repeat(MAX_BODY_CHARS + 1);
        let xml = format!("<w:document><w:p><w:r><w:t>{long}</w:t></w:r></w:p></w:document>");
        let got = extract_bytes(
            "documents/long.docx",
            &zip_with(&[("word/document.xml", &xml)]),
        );
        assert_eq!(got.body.chars().count(), MAX_BODY_CHARS);
        assert!(got.truncated);
        assert!(!extract_bytes("documents/a.md", "短".as_bytes()).truncated);
    }

    #[test]
    fn a_page_without_text_yields_nothing_not_the_metadata() {
        let got = extract_bytes("documents/scan.pdf", &cid_pdf("0 0 10 10 re f", CMAP));
        assert_eq!(got.extractor, "pdf-empty");
        assert_eq!(got.body, "");
    }

    #[test]
    fn encrypted_pdf_is_filename_only() {
        let pdf = b"%PDF-1.1\n/Encrypt 1 0 R\nBT (secret payroll) Tj ET\n";
        let got = extract_bytes("documents/finance/locked.pdf", pdf);
        assert_eq!(got.extractor, "pdf-encrypted");
        assert!(got.body.is_empty());
    }

    #[test]
    fn xlsx_reads_shared_strings() {
        let bytes = zip_with(&[(
            "xl/sharedStrings.xml",
            "<sst><si><t>差旅报销上限</t></si></sst>",
        )]);
        let got = extract_bytes("documents/finance/budget.xlsx", &bytes);
        assert_eq!(got.extractor, "office-xlsx");
        assert!(got.body.contains("差旅报销上限"));
    }

    #[test]
    fn xlsx_reads_numbers_and_sheets_in_order() {
        let sheet =
            |v: &str| format!("<worksheet><row><c r=\"A1\"><v>{v}</v></c></row></worksheet>");
        let bytes = zip_with(&[
            ("xl/worksheets/sheet10.xml", &sheet("10")),
            ("xl/worksheets/sheet2.xml", &sheet("120000")),
        ]);
        let got = extract_bytes("documents/finance/budget.xlsx", &bytes);
        assert_eq!(got.body, "120000\n10");
    }

    #[test]
    fn pptx_reads_slide_text() {
        let bytes = zip_with(&[(
            "ppt/slides/slide1.xml",
            "<p:sld><a:t>入职培训第一天</a:t></p:sld>",
        )]);
        let got = extract_bytes("documents/hr/onboard.pptx", &bytes);
        assert_eq!(got.extractor, "office-pptx");
        assert!(got.body.contains("入职培训第一天"));
    }

    #[test]
    fn json_and_csv_bodies_are_extracted() {
        let json = extract_bytes("documents/config.json", br#"{"owner":"finance-team"}"#);
        assert_eq!(json.extractor, "utf8");
        assert!(json.body.contains("finance-team"));
        let csv = extract_bytes("documents/budget.csv", "item,amount\nrent,1200".as_bytes());
        assert!(csv.body.contains("rent"));
    }

    fn zip_with(files: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut buf);
            for (name, body) in files {
                zip.start_file(*name, SimpleFileOptions::default()).unwrap();
                zip.write_all(body.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        }
        buf.into_inner()
    }
}
