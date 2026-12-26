//! Text extraction for 资料库 search.
//!
//! Plain-text formats are read as UTF-8. Office files are zip+xml, same idea as
//! the wiki maintainer's extractors. PDF text goes through each font's ToUnicode
//! map; a file too damaged to parse falls back to a scan for literal strings. Formats with no extractor still enter
//! the index by filename so a lazy or binary file remains findable.

use std::io::{Cursor, Read};

use flate2::read::ZlibDecoder;
use zip::ZipArchive;

/// Bytes larger than this are indexed by filename only.
pub const MAX_EXTRACT_BYTES: u64 = 12 * 1024 * 1024;
/// Cap stored body so one huge CSV cannot dominate the index file.
pub const MAX_BODY_CHARS: usize = 200_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extracted {
    pub body: String,
    pub extractor: &'static str,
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
        _ if is_text_extension(&ext) || looks_like_text(bytes) => extract_utf8(bytes),
        _ => Extracted {
            body: String::new(),
            extractor: "filename",
        },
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
    std::str::from_utf8(sample).is_ok()
}

fn extract_utf8(bytes: &[u8]) -> Extracted {
    let text = String::from_utf8_lossy(bytes);
    Extracted {
        body: clip_body(&text),
        extractor: "utf8",
    }
}

fn clip_body(text: &str) -> String {
    let mut out = String::new();
    for (i, ch) in text.chars().enumerate() {
        if i >= MAX_BODY_CHARS {
            break;
        }
        if ch == '\0' {
            continue;
        }
        out.push(ch);
    }
    out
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
        return Extracted {
            body: String::new(),
            extractor,
        };
    };
    let body = match kind {
        OfficeKind::Docx => zip_xml_texts(&mut archive, |name| name == "word/document.xml", "w:t"),
        OfficeKind::Pptx => zip_xml_texts(
            &mut archive,
            |name| name.starts_with("ppt/slides/slide") && name.ends_with(".xml"),
            "a:t",
        ),
        OfficeKind::Xlsx => {
            let shared = zip_xml_texts(&mut archive, |name| name == "xl/sharedStrings.xml", "t");
            let sheets = zip_xml_texts(
                &mut archive,
                |name| name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml"),
                "t",
            );
            [shared, sheets]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        }
    };
    Extracted {
        body: clip_body(&body),
        extractor,
    }
}

fn zip_xml_texts(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    mut keep: impl FnMut(&str) -> bool,
    tag: &str,
) -> String {
    let mut names: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            archive
                .by_index(i)
                .ok()
                .and_then(|f| f.name().ok().map(|n| n.into_owned()))
        })
        .filter(|name| keep(name))
        .collect();
    names.sort();
    let mut parts = Vec::new();
    for name in names {
        let Ok(mut file) = archive.by_name(&name) else {
            continue;
        };
        let mut xml = String::new();
        if file.read_to_string(&mut xml).is_err() {
            continue;
        }
        let texts = xml_tag_texts(&xml, tag);
        if !texts.is_empty() {
            parts.push(texts.join(""));
        }
    }
    parts.join("\n")
}

fn xml_tag_texts(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after_open = &rest[start + open.len()..];
        let Some(gt) = after_open.find('>') else {
            break;
        };
        if after_open[..gt].ends_with('/') {
            rest = &after_open[gt + 1..];
            continue;
        }
        let inner_start = &after_open[gt + 1..];
        let Some(end) = inner_start.find(&close) else {
            break;
        };
        let inner = inner_start[..end].replace("<", " ");
        let decoded = decode_xml(&strip_tags(&inner));
        if !decoded.trim().is_empty() {
            out.push(decoded);
        }
        rest = &inner_start[end + close.len()..];
    }
    out
}

fn strip_tags(text: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn decode_xml(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

fn extract_pdf(bytes: &[u8]) -> Extracted {
    if bytes.windows(8).any(|w| w == b"/Encrypt") {
        return Extracted {
            body: String::new(),
            extractor: "pdf-encrypted",
        };
    }
    if let Some(body) = pdf_text_layer(bytes) {
        return Extracted {
            extractor: if body.is_empty() {
                "pdf-empty"
            } else {
                "pdf-text"
            },
            body,
        };
    }
    let mut chunks = Vec::new();
    collect_pdf_strings(bytes, &mut chunks);
    for stream in pdf_streams(bytes) {
        collect_pdf_strings(&stream, &mut chunks);
    }
    let body = chunks.join(" ");
    Extracted {
        body: clip_body(&body),
        extractor: if body.trim().is_empty() {
            "pdf-empty"
        } else {
            "pdf-text"
        },
    }
}

/// Text of every page, or `None` when the file does not parse as a PDF.
///
/// An empty string means it parsed and has no text layer (a scan). That must
/// not fall through to the literal scan, which would return the document's
/// metadata, or raw glyph ids, as if they were its content.
fn pdf_text_layer(bytes: &[u8]) -> Option<String> {
    // The input is whatever someone uploaded. A parser bug on one file must not
    // take the search down with it.
    std::panic::catch_unwind(|| {
        let doc = lopdf::Document::load_mem(bytes).ok()?;
        let pages = doc.get_pages();
        if pages.is_empty() {
            return None;
        }
        let mut body = String::new();
        let mut chars = 0usize;
        for number in pages.keys() {
            let Ok(text) = doc.extract_text(&[*number]) else {
                continue;
            };
            // lopdf's stand-in for a font it has no mapping for.
            if text.contains("Unimplemented?") {
                continue;
            }
            chars += text.chars().count();
            body.push_str(&text);
            body.push('\n');
            if chars >= MAX_BODY_CHARS {
                break;
            }
        }
        Some(clip_body(body.trim()))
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
    let mut decoder = ZlibDecoder::new(raw);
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
             /Resources << /Font << /F1 5 0 R >> >> >>"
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
