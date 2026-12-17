//! The text in a file the user attaches to a question in Ask, for the agent to
//! read: a text file as it is, and a Word, Excel or PowerPoint file, or an
//! OpenDocument one, from the XML inside it. Only the words and numbers: no
//! formatting, pictures or formulas. Every read stops at a cap, so an outsized
//! or hostile file (a zip bomb) is read as far as the cap and no further.
//!
//! A PDF's text comes from the renderer, which reads it with pdf.js
//! ([`super::uploads::prepare`]).

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use crate::commands::util::looks_binary;

/// The most text kept of a file, in bytes.
pub const MAX_TEXT: usize = 2_000_000;
/// The most read of one part of a document (one XML file in it), and of all of them.
const MAX_PART: u64 = 48 * 1024 * 1024;
const MAX_PARTS: u64 = 160 * 1024 * 1024;
/// The most of a sheet read.
const MAX_ROWS: usize = 5_000;
const MAX_COLUMNS: usize = 200;
/// Extensions of files that are text, whatever their first bytes look like.
const TEXT_EXTS: &[&str] = &[
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "ndjson", "xml", "html", "htm", "yaml", "yml", "toml", "ini",
  "cfg", "conf", "log", "lrc", "srt", "vtt", "sql", "graphql", "gql", "dax", "js", "jsx", "mjs", "cjs", "ts", "tsx",
  "css", "scss", "py", "rb", "go", "rs", "java", "kt", "cs", "c", "h", "cpp", "hpp", "swift", "php", "sh", "ps1", "bat",
  "r", "tex", "rtf", "ics", "vcf",
];
/// Extensions of files with no text to read, whatever their first bytes look like.
const NOT_TEXT_EXTS: &[&str] = &[
  "pdf", "doc", "xls", "ppt", "zip", "7z", "rar", "gz", "tgz", "bz2", "xz", "tar", "exe", "dll", "msi", "bin", "iso",
  "dmg", "pkg", "apk", "jar", "woff", "woff2", "ttf", "otf", "eot", "psd", "ai", "sketch", "fig", "heic", "heif", "tif",
  "tiff", "epub", "pbix", "pbit",
];

/// Pages, slides or sheets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parts {
  Pages(u32),
  Slides(u32),
  Sheets(u32),
}

/// What a file's text is.
#[derive(Debug, Default, PartialEq)]
pub struct Extracted {
  pub text: String,
  pub parts: Option<Parts>,
}

/// The text of the file at `path`; `None` when it has none Ask can read (a
/// picture, a recording, an archive, a PDF, or an old binary Office file).
/// `Err` says why a document that should have text can't be read.
pub fn extract(path: &Path) -> Result<Option<Extracted>, String> {
  let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
  let office = |kind| -> Result<Option<Extracted>, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut zip = Zip::open(file, MAX_PART, MAX_PARTS)?;
    Ok(Some(match kind {
      Office::Word => word(&mut zip)?,
      Office::Excel => excel(&mut zip)?,
      Office::PowerPoint => powerpoint(&mut zip)?,
      Office::Open(kind) => open_document(&mut zip, kind)?,
    }))
  };
  match ext.as_str() {
    "docx" | "docm" | "dotx" | "dotm" => office(Office::Word),
    "xlsx" | "xlsm" | "xltx" | "xltm" => office(Office::Excel),
    "pptx" | "pptm" | "potx" | "potm" | "ppsx" | "ppsm" => office(Office::PowerPoint),
    "odt" | "ott" => office(Office::Open(OpenKind::Text)),
    "ods" | "ots" => office(Office::Open(OpenKind::Sheets)),
    "odp" | "otp" => office(Office::Open(OpenKind::Slides)),
    _ if NOT_TEXT_EXTS.contains(&ext.as_str()) => Ok(None),
    _ if super::media::type_of(&format!("x.{ext}")).is_some_and(|(kind, _)| kind != super::media::MediaKind::Text) => {
      Ok(None)
    }
    _ => text_file(path, TEXT_EXTS.contains(&ext.as_str())),
  }
}

#[derive(Clone, Copy)]
enum Office {
  Word,
  Excel,
  PowerPoint,
  Open(OpenKind),
}

#[derive(Clone, Copy, PartialEq)]
enum OpenKind {
  Text,
  Sheets,
  Slides,
}

/* ---------------------------------- text ---------------------------------- */

/// A text file's text: UTF-8 (with or without its byte order mark) or UTF-16
/// with one. `known` says its extension is a text file's; otherwise a file
/// whose start looks binary has none.
fn text_file(path: &Path, known: bool) -> Result<Option<Extracted>, String> {
  let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
  let mut bytes = Vec::new();
  file.take(MAX_TEXT as u64 * 2 + 4).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
  let utf16 = |be: bool| -> String {
    let units: Vec<u16> = bytes[2..]
      .chunks_exact(2)
      .map(|pair| if be { u16::from_be_bytes([pair[0], pair[1]]) } else { u16::from_le_bytes([pair[0], pair[1]]) })
      .collect();
    String::from_utf16_lossy(&units)
  };
  let text = if bytes.starts_with(&[0xFF, 0xFE]) {
    utf16(false)
  } else if bytes.starts_with(&[0xFE, 0xFF]) {
    utf16(true)
  } else if !known && looks_binary(&bytes) {
    return Ok(None);
  } else {
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    String::from_utf8_lossy(body).into_owned()
  };
  Ok(Some(Extracted { text: tidy(&cut(text)), parts: None }))
}

/// `text` cut to [`MAX_TEXT`] bytes, on a character's edge.
fn cut(mut text: String) -> String {
  if text.len() > MAX_TEXT {
    let mut end = MAX_TEXT;
    while !text.is_char_boundary(end) {
      end -= 1;
    }
    text.truncate(end);
  }
  text
}

/// Lines without trailing spaces, `\r\n` as `\n`, and at most one blank line in a row.
fn tidy(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut blank = 0;
  for line in text.replace("\r\n", "\n").replace('\r', "\n").lines() {
    let line = line.trim_end();
    if line.is_empty() {
      blank += 1;
      if blank > 1 {
        continue;
      }
    } else {
      blank = 0;
    }
    out.push_str(line);
    out.push('\n');
  }
  out.trim_matches('\n').to_string()
}

/// Text being built, up to [`MAX_TEXT`]: past it, everything more is dropped.
#[derive(Default)]
struct Out {
  text: String,
  full: bool,
}

impl Out {
  fn push(&mut self, s: &str) {
    if self.full {
      return;
    }
    if self.text.len() + s.len() > MAX_TEXT {
      self.full = true;
      return;
    }
    self.text.push_str(s);
  }

  /// End a row of cells: no tabs at its end.
  fn end_row(&mut self) {
    let kept = self.text.trim_end_matches('\t').len();
    self.text.truncate(kept);
    self.push("\n");
  }

  fn done(self, parts: Option<Parts>) -> Extracted {
    Extracted { text: tidy(&self.text), parts }
  }
}

/* ----------------------------------- XML ----------------------------------- */

/// One piece of an XML document: a tag that opens (or opens and closes) an
/// element, one that closes it, or the text between tags.
#[derive(Debug, PartialEq)]
enum Tok<'a> {
  Open { name: &'a str, attrs: &'a str, empty: bool },
  Close(&'a str),
  Text(&'a str),
}

/// The pieces of an XML document, in order. Comments, declarations and
/// processing instructions are skipped; it doesn't check the document is
/// well formed.
struct Scan<'a> {
  s: &'a str,
  i: usize,
}

impl<'a> Scan<'a> {
  fn new(s: &'a str) -> Self {
    Scan { s, i: 0 }
  }
}

impl<'a> Iterator for Scan<'a> {
  type Item = Tok<'a>;

  fn next(&mut self) -> Option<Tok<'a>> {
    loop {
      let rest = &self.s[self.i..];
      if rest.is_empty() {
        return None;
      }
      if !rest.starts_with('<') {
        let end = rest.find('<').unwrap_or(rest.len());
        self.i += end;
        return Some(Tok::Text(&rest[..end]));
      }
      if rest.starts_with("<!--") {
        self.i += rest.find("-->").map_or(rest.len(), |end| end + 3);
        continue;
      }
      if let Some(data) = rest.strip_prefix("<![CDATA[") {
        let end = data.find("]]>").unwrap_or(data.len());
        self.i += (9 + end + 3).min(rest.len());
        return Some(Tok::Text(&data[..end]));
      }
      if rest.starts_with("<?") || rest.starts_with("<!") {
        self.i += rest.find('>').map_or(rest.len(), |end| end + 1);
        continue;
      }
      let Some(end) = rest.find('>') else {
        self.i = self.s.len();
        return None;
      };
      let inner = &rest[1..end];
      self.i += end + 1;
      if let Some(name) = inner.strip_prefix('/') {
        return Some(Tok::Close(name.trim()));
      }
      let empty = inner.ends_with('/');
      let inner = inner.trim_end_matches('/');
      let (name, attrs) = match inner.find(char::is_whitespace) {
        Some(at) => (&inner[..at], &inner[at..]),
        None => (inner, ""),
      };
      return Some(Tok::Open { name, attrs, empty });
    }
  }
}

/// The value of attribute `name` in a tag's attributes.
fn attr<'a>(attrs: &'a str, name: &str) -> Option<Cow<'a, str>> {
  let mut from = 0;
  while let Some(found) = attrs[from..].find(name) {
    let at = from + found;
    from = at + name.len();
    let starts = at == 0 || attrs[..at].ends_with(char::is_whitespace);
    let Some(value) = attrs[from..].trim_start().strip_prefix('=') else { continue };
    if !starts {
      continue;
    }
    let value = value.trim_start();
    let quote = value.chars().next()?;
    if quote != '"' && quote != '\'' {
      return None;
    }
    let inner = &value[1..];
    let end = inner.find(quote)?;
    return Some(unescape(&inner[..end]));
  }
  None
}

/// XML text with its character references and the five named entities decoded.
fn unescape(s: &str) -> Cow<'_, str> {
  if !s.contains('&') {
    return Cow::Borrowed(s);
  }
  let mut out = String::with_capacity(s.len());
  let mut rest = s;
  while let Some(at) = rest.find('&') {
    out.push_str(&rest[..at]);
    let tail = &rest[at..];
    let semi = tail.as_bytes().iter().take(12).position(|&b| b == b';');
    let decoded = semi.and_then(|semi| {
      let entity = &tail[1..semi];
      let ch = match entity {
        "lt" => Some('<'),
        "gt" => Some('>'),
        "amp" => Some('&'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => entity
          .strip_prefix("#x")
          .or_else(|| entity.strip_prefix("#X"))
          .and_then(|hex| u32::from_str_radix(hex, 16).ok())
          .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse().ok()))
          .and_then(char::from_u32),
      };
      ch.map(|ch| (ch, semi))
    });
    match decoded {
      Some((ch, semi)) => {
        out.push(ch);
        rest = &tail[semi + 1..];
      }
      None => {
        out.push('&');
        rest = &tail[1..];
      }
    }
  }
  out.push_str(rest);
  Cow::Owned(out)
}

/// A relationships part (`*.rels`): each relationship's id and target.
fn relationships(xml: &str) -> HashMap<String, String> {
  Scan::new(xml)
    .filter_map(|tok| match tok {
      Tok::Open { name: "Relationship", attrs, .. } => {
        Some((attr(attrs, "Id")?.into_owned(), attr(attrs, "Target")?.into_owned()))
      }
      _ => None,
    })
    .collect()
}

/// A relationship's target, as a path in the package: from the root when it
/// starts with `/`, else from `dir`.
fn resolve(dir: &str, target: &str) -> String {
  if let Some(absolute) = target.strip_prefix('/') {
    return absolute.to_string();
  }
  let mut parts: Vec<&str> = dir.split('/').filter(|part| !part.is_empty()).collect();
  for segment in target.split('/') {
    match segment {
      "" | "." => {}
      ".." => {
        parts.pop();
      }
      segment => parts.push(segment),
    }
  }
  parts.join("/")
}

/* ----------------------------------- zip ----------------------------------- */

/// A document's package, read a part at a time, within caps.
struct Zip {
  archive: zip::ZipArchive<std::fs::File>,
  part_cap: u64,
  left: u64,
}

impl Zip {
  fn open(file: std::fs::File, part_cap: u64, total_cap: u64) -> Result<Zip, String> {
    let archive = zip::ZipArchive::new(file).map_err(|_| "It isn't a document Ask can open: it may be damaged.".to_string())?;
    Ok(Zip { archive, part_cap, left: total_cap })
  }

  /// The part `name` as text; `None` when the package has no such part.
  fn part(&mut self, name: &str) -> Result<Option<String>, String> {
    // Some Windows tools write parts' names with backslashes.
    let index = self.archive.index_for_name(name).or_else(|| self.archive.index_for_name(&name.replace('/', "\\")));
    let Some(index) = index else { return Ok(None) };
    let entry = self.archive.by_index(index).map_err(|_| format!("Its part {name} can't be read: the file may be damaged."))?;
    let room = self.part_cap.min(self.left);
    let mut bytes = Vec::new();
    entry
      .take(room + 1)
      .read_to_end(&mut bytes)
      .map_err(|_| format!("Its part {name} can't be read: the file may be damaged."))?;
    if bytes.len() as u64 > room {
      return Err("It's too big to read: it holds more text than Ask reads.".into());
    }
    self.left -= bytes.len() as u64;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
  }

  /// The parts' names, with `/` between their folders.
  fn names(&self) -> Vec<String> {
    self.archive.file_names().filter_map(Result::ok).map(|name| name.replace('\\', "/")).collect()
  }
}

/// The parts named `<dir><prefix><number>.xml`, in the order of their numbers.
fn numbered(names: &[String], dir: &str, prefix: &str) -> Vec<String> {
  let mut found: Vec<(u32, String)> = names
    .iter()
    .filter_map(|name| {
      let number = name.strip_prefix(dir)?.strip_prefix(prefix)?.strip_suffix(".xml")?;
      Some((number.parse().ok()?, name.clone()))
    })
    .collect();
  found.sort();
  found.into_iter().map(|(_, name)| name).collect()
}

/* ---------------------------------- Word ---------------------------------- */

fn word(zip: &mut Zip) -> Result<Extracted, String> {
  let xml = zip.part("word/document.xml")?.ok_or("It isn't a Word document: it has no word/document.xml.")?;
  let mut out = Out::default();
  let mut run = 0usize;
  let mut text = false;
  for tok in Scan::new(&xml) {
    match tok {
      Tok::Open { name: "w:r", empty: false, .. } => run += 1,
      Tok::Close("w:r") => run = run.saturating_sub(1),
      Tok::Open { name: "w:t", empty: false, .. } if run > 0 => text = true,
      Tok::Close("w:t") => text = false,
      Tok::Text(t) if text => out.push(&unescape(t)),
      // Inside a run, these are the text's own tabs and breaks; elsewhere
      // (a paragraph's tab stops) they aren't text.
      Tok::Open { name: "w:tab", .. } if run > 0 => out.push("\t"),
      Tok::Open { name: "w:br" | "w:cr", .. } if run > 0 => out.push("\n"),
      Tok::Open { name: "w:p", empty: true, .. } | Tok::Close("w:p") => out.push("\n"),
      Tok::Close("w:tc") => {
        // A cell's last paragraph ends its column, not a line.
        if out.text.ends_with('\n') {
          out.text.pop();
        }
        out.push("\t");
      }
      Tok::Close("w:tr") => out.end_row(),
      _ => {}
    }
    if out.full {
      break;
    }
  }
  Ok(out.done(None))
}

/* ------------------------------- PowerPoint ------------------------------- */

fn powerpoint(zip: &mut Zip) -> Result<Extracted, String> {
  let names = zip.names();
  // The slides in the order the presentation shows them, else in the order of their numbers.
  let mut slides = Vec::new();
  if let (Some(presentation), Some(rels)) =
    (zip.part("ppt/presentation.xml")?, zip.part("ppt/_rels/presentation.xml.rels")?)
  {
    let rels = relationships(&rels);
    for tok in Scan::new(&presentation) {
      if let Tok::Open { name: "p:sldId", attrs, .. } = tok {
        if let Some(target) = attr(attrs, "r:id").and_then(|id| rels.get(id.as_ref())) {
          slides.push(resolve("ppt", target));
        }
      }
    }
  }
  if slides.is_empty() {
    slides = numbered(&names, "ppt/slides/", "slide");
  }
  let mut out = Out::default();
  let mut count = 0;
  for slide in &slides {
    let Some(xml) = zip.part(slide)? else { continue };
    count += 1;
    out.push(&format!("--- Slide {count} ---\n"));
    let mut text = false;
    for tok in Scan::new(&xml) {
      match tok {
        Tok::Open { name: "a:t", empty: false, .. } => text = true,
        Tok::Close("a:t") => text = false,
        Tok::Text(t) if text => out.push(&unescape(t)),
        Tok::Open { name: "a:br", .. } => out.push("\n"),
        Tok::Close("a:p") => out.push("\n"),
        Tok::Close("a:tc") => out.push("\t"),
        Tok::Close("a:tr") => out.end_row(),
        _ => {}
      }
    }
    out.push("\n");
    if out.full {
      break;
    }
  }
  Ok(out.done(Some(Parts::Slides(count))))
}

/* ---------------------------------- Excel ---------------------------------- */

/// The shared strings: each `<si>`'s text, without its phonetic guides.
fn shared_strings(xml: &str) -> Vec<String> {
  let mut out = Vec::new();
  let mut item: Option<String> = None;
  let mut phonetic = 0usize;
  let mut text = false;
  for tok in Scan::new(xml) {
    match tok {
      Tok::Open { name: "si", empty, .. } => {
        if empty {
          out.push(String::new());
        } else {
          item = Some(String::new());
        }
      }
      Tok::Close("si") => out.push(item.take().unwrap_or_default()),
      Tok::Open { name: "rPh", empty: false, .. } => phonetic += 1,
      Tok::Close("rPh") => phonetic = phonetic.saturating_sub(1),
      Tok::Open { name: "t", empty: false, .. } => text = true,
      Tok::Close("t") => text = false,
      Tok::Text(t) if text && phonetic == 0 => {
        if let Some(item) = item.as_mut() {
          item.push_str(&unescape(t));
        }
      }
      _ => {}
    }
  }
  out
}

/// Whether a number format shows a date or time: it has days, months with
/// days or years, years, hours or seconds, outside quoted text and `[…]`.
fn is_date_format(code: &str) -> bool {
  let mut plain = String::new();
  let mut chars = code.chars();
  let (mut quoted, mut bracket) = (false, false);
  while let Some(c) = chars.next() {
    match c {
      '"' => quoted = !quoted,
      '\\' if !quoted => {
        chars.next();
      }
      '[' if !quoted => bracket = true,
      ']' if !quoted => bracket = false,
      _ if quoted || bracket => {}
      c => plain.push(c.to_ascii_lowercase()),
    }
  }
  let has = |c: char| plain.contains(c);
  has('y') || has('d') || has('h') || plain.contains("ss") || (has('m') && (has('y') || has('d')))
}

/// For each cell style, whether it shows a date.
fn date_styles(xml: &str) -> Vec<bool> {
  let mut custom: HashMap<u32, bool> = HashMap::new();
  let mut styles = Vec::new();
  let mut in_cell_styles = false;
  for tok in Scan::new(xml) {
    match tok {
      Tok::Open { name: "numFmt", attrs, .. } => {
        if let (Some(id), Some(code)) = (attr(attrs, "numFmtId").and_then(|id| id.parse().ok()), attr(attrs, "formatCode")) {
          custom.insert(id, is_date_format(&code));
        }
      }
      Tok::Open { name: "cellXfs", empty: false, .. } => in_cell_styles = true,
      Tok::Close("cellXfs") => in_cell_styles = false,
      Tok::Open { name: "xf", attrs, .. } if in_cell_styles => {
        let id: u32 = attr(attrs, "numFmtId").and_then(|id| id.parse().ok()).unwrap_or(0);
        styles.push(matches!(id, 14..=22 | 45..=47) || custom.get(&id).copied().unwrap_or(false));
      }
      _ => {}
    }
  }
  styles
}

/// A date serial number as ISO 8601: a date, a date and time, or a time.
fn excel_date(serial: f64, date1904: bool) -> Option<String> {
  if !serial.is_finite() || !(0.0..=2_958_466.0).contains(&serial) {
    return None;
  }
  let days = serial.floor();
  let seconds = ((serial - days) * 86_400.0).round() as i64;
  let days = days as i64 + seconds / 86_400;
  let seconds = seconds % 86_400;
  let time = (seconds > 0).then(|| {
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if s > 0 { format!("{h:02}:{m:02}:{s:02}") } else { format!("{h:02}:{m:02}") }
  });
  if days == 0 && !date1904 {
    return Some(time.unwrap_or_else(|| "00:00".into()));
  }
  // Excel counts 1900-02-29, which never was: from day 61 on, the count is one ahead.
  let base = if date1904 {
    chrono::NaiveDate::from_ymd_opt(1904, 1, 1)?
  } else if days >= 61 {
    chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?
  } else {
    chrono::NaiveDate::from_ymd_opt(1899, 12, 31)?
  };
  let date = base.checked_add_signed(chrono::Duration::days(days))?.format("%Y-%m-%d").to_string();
  Some(match time {
    Some(time) => format!("{date} {time}"),
    None => date,
  })
}

/// A cell reference's column, from 0 (`A1` is 0, `AB3` is 27).
fn column_of(reference: &str) -> Option<usize> {
  let letters: Vec<u8> = reference.bytes().take_while(u8::is_ascii_alphabetic).collect();
  if letters.is_empty() || letters.len() > 3 {
    return None;
  }
  Some(letters.iter().fold(0usize, |n, b| n * 26 + (b.to_ascii_uppercase() - b'A' + 1) as usize) - 1)
}

struct Cell {
  column: usize,
  kind: String,
  style: usize,
  value: String,
  inline: String,
}

/// What a cell shows.
fn cell_text(cell: &Cell, shared: &[String], dates: &[bool], date1904: bool) -> String {
  let text = match cell.kind.as_str() {
    "s" => cell.value.trim().parse::<usize>().ok().and_then(|i| shared.get(i)).cloned().unwrap_or_default(),
    "inlineStr" => cell.inline.clone(),
    "b" => if cell.value.trim() == "1" { "TRUE".into() } else { "FALSE".into() },
    "str" | "e" | "d" => cell.value.clone(),
    _ => {
      let number = cell.value.trim();
      match (dates.get(cell.style).copied().unwrap_or(false), number.parse::<f64>()) {
        (true, Ok(serial)) => excel_date(serial, date1904).unwrap_or_else(|| number.to_string()),
        _ => number.to_string(),
      }
    }
  };
  text.replace(['\t', '\n', '\r'], " ")
}

fn excel(zip: &mut Zip) -> Result<Extracted, String> {
  let workbook = zip.part("xl/workbook.xml")?.ok_or("It isn't an Excel workbook: it has no xl/workbook.xml.")?;
  let shared = zip.part("xl/sharedStrings.xml")?.map(|xml| shared_strings(&xml)).unwrap_or_default();
  let dates = zip.part("xl/styles.xml")?.map(|xml| date_styles(&xml)).unwrap_or_default();
  let rels = zip.part("xl/_rels/workbook.xml.rels")?.map(|xml| relationships(&xml)).unwrap_or_default();
  let mut date1904 = false;
  let mut sheets: Vec<(String, String)> = Vec::new();
  for tok in Scan::new(&workbook) {
    match tok {
      Tok::Open { name: "workbookPr", attrs, .. } => {
        date1904 = attr(attrs, "date1904").is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
      }
      Tok::Open { name: "sheet", attrs, .. } => {
        let name = attr(attrs, "name").map(Cow::into_owned).unwrap_or_default();
        if let Some(target) = attr(attrs, "r:id").and_then(|id| rels.get(id.as_ref())) {
          sheets.push((name, resolve("xl", target)));
        }
      }
      _ => {}
    }
  }
  let mut out = Out::default();
  let mut count = 0;
  for (name, path) in &sheets {
    let Some(xml) = zip.part(path)? else { continue };
    count += 1;
    out.push(&format!("## Sheet: {name}\n"));
    let mut row: Vec<String> = Vec::new();
    let mut rows = 0;
    let mut cell: Option<Cell> = None;
    let (mut in_value, mut in_text) = (false, false);
    for tok in Scan::new(&xml) {
      match tok {
        Tok::Open { name: "row", .. } => row.clear(),
        Tok::Close("row") => {
          if row.iter().any(|c| !c.is_empty()) {
            out.push(&row.join("\t"));
            out.end_row();
            rows += 1;
          }
          if rows >= MAX_ROWS {
            out.push(&format!("(More rows: Ask reads the first {MAX_ROWS}.)\n"));
            break;
          }
        }
        Tok::Open { name: "c", attrs, empty } => {
          let next = Cell {
            column: attr(attrs, "r").and_then(|r| column_of(&r)).unwrap_or(row.len()),
            kind: attr(attrs, "t").map(Cow::into_owned).unwrap_or_default(),
            style: attr(attrs, "s").and_then(|s| s.parse().ok()).unwrap_or(0),
            value: String::new(),
            inline: String::new(),
          };
          if empty {
            cell = None;
          } else {
            cell = Some(next);
          }
        }
        Tok::Open { name: "v", empty: false, .. } => in_value = true,
        Tok::Close("v") => in_value = false,
        Tok::Open { name: "t", empty: false, .. } => in_text = true,
        Tok::Close("t") => in_text = false,
        Tok::Text(t) if in_value || in_text => {
          if let Some(cell) = cell.as_mut() {
            if in_value {
              cell.value.push_str(&unescape(t));
            } else {
              cell.inline.push_str(&unescape(t));
            }
          }
        }
        Tok::Close("c") => {
          if let Some(done) = cell.take() {
            if done.column < MAX_COLUMNS {
              if row.len() <= done.column {
                row.resize(done.column + 1, String::new());
              }
              row[done.column] = cell_text(&done, &shared, &dates, date1904);
            }
          }
        }
        _ => {}
      }
      if out.full {
        break;
      }
    }
    out.push("\n");
    if out.full {
      break;
    }
  }
  Ok(out.done(Some(Parts::Sheets(count))))
}

/* ------------------------------- OpenDocument ------------------------------- */

fn open_document(zip: &mut Zip, kind: OpenKind) -> Result<Extracted, String> {
  let xml = zip.part("content.xml")?.ok_or("It isn't an OpenDocument file: it has no content.xml.")?;
  let mut out = Out::default();
  let mut paragraph = 0usize;
  let mut count = 0;
  for tok in Scan::new(&xml) {
    match tok {
      Tok::Open { name: "text:p" | "text:h", empty: false, .. } => paragraph += 1,
      Tok::Open { name: "text:p" | "text:h", empty: true, .. } => out.push("\n"),
      Tok::Close("text:p" | "text:h") => {
        paragraph = paragraph.saturating_sub(1);
        out.push("\n");
      }
      Tok::Open { name: "text:tab", .. } => out.push("\t"),
      Tok::Open { name: "text:line-break", .. } => out.push("\n"),
      Tok::Open { name: "text:s", attrs, .. } => {
        let spaces = attr(attrs, "text:c").and_then(|c| c.parse::<usize>().ok()).unwrap_or(1).min(100);
        out.push(&" ".repeat(spaces));
      }
      Tok::Text(t) if paragraph > 0 => out.push(&unescape(t)),
      Tok::Close("table:table-cell") => {
        // A cell's paragraph ends with a line break: the cell ends the line's column instead.
        if out.text.ends_with('\n') {
          out.text.pop();
        }
        out.push("\t");
      }
      Tok::Close("table:table-row") => out.end_row(),
      Tok::Open { name: "table:table", attrs, empty: false } if kind == OpenKind::Sheets => {
        count += 1;
        let name = attr(attrs, "table:name").map(Cow::into_owned).unwrap_or_default();
        out.push(&format!("## Sheet: {name}\n"));
      }
      Tok::Open { name: "draw:page", empty: false, .. } if kind == OpenKind::Slides => {
        count += 1;
        out.push(&format!("--- Slide {count} ---\n"));
      }
      _ => {}
    }
    if out.full {
      break;
    }
  }
  let parts = match kind {
    OpenKind::Text => None,
    OpenKind::Sheets => Some(Parts::Sheets(count)),
    OpenKind::Slides => Some(Parts::Slides(count)),
  };
  Ok(out.done(parts))
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Write;
  use zip::write::SimpleFileOptions;

  fn temp(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("fab-ask-extract-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
  }

  fn package(name: &str, parts: &[(&str, &str)]) -> std::path::PathBuf {
    let path = temp(name);
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    for (part, text) in parts {
      zip.start_file(*part, SimpleFileOptions::default()).unwrap();
      zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
    path
  }

  fn text_of(path: &Path) -> Extracted {
    extract(path).unwrap().unwrap()
  }

  #[test]
  fn word_reads_paragraphs_runs_and_tables() {
    let path = package(
      "Brief.docx",
      &[(
        "word/document.xml",
        r#"<?xml version="1.0"?><w:document xmlns:w="x"><w:body>
<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Q3 &amp; Q4</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> plan</w:t></w:r></w:p>
<w:p/>
<w:p><w:r><w:t>Line one</w:t><w:br/><w:t>Line two</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>West</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>&#8364;1,200</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>"#,
      )],
    );
    let text = text_of(&path).text;
    assert_eq!(text, "Q3 & Q4\t plan\n\nLine one\nLine two\nRegion\tTotal\nWest\t€1,200", "deleted text and tab stops aren't text");
  }

  #[test]
  fn parts_named_with_backslashes_are_read_too() {
    // As .NET Framework's ZipFile.CreateFromDirectory names them.
    let path = package(
      "Trip.docx",
      &[("word\\document.xml", r#"<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>Lisbon</w:t></w:r></w:p></w:body></w:document>"#)],
    );
    assert_eq!(text_of(&path).text, "Lisbon");
  }

  #[test]
  fn excel_reads_each_sheet_with_strings_numbers_and_dates() {
    let path = package(
      "Deals.xlsx",
      &[
        (
          "xl/workbook.xml",
          r#"<workbook><workbookPr/><sheets><sheet name="Deals" sheetId="1" r:id="rId2"/><sheet name="Notes &amp; more" sheetId="2" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
          "xl/_rels/workbook.xml.rels",
          r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet1.xml"/></Relationships>"#,
        ),
        (
          "xl/sharedStrings.xml",
          r#"<sst><si><t>Customer</t></si><si><r><t>Con</t></r><r><t>toso</t></r><rPh><t>コン</t></rPh></si><si/></sst>"#,
        ),
        (
          "xl/styles.xml",
          r#"<styleSheet><numFmts><numFmt numFmtId="164" formatCode="d\-mmm\-yy"/><numFmt numFmtId="165" formatCode="&quot;Day&quot; 0"/></numFmts>
<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>"#,
        ),
        (
          "xl/worksheets/sheet1.xml",
          r#"<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Closed</t></is></c></row>
<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>1200.5</v></c><c r="C2" s="1"><v>45306</v></c><c r="D2" s="2"><v>45306.75</v></c><c r="E2" s="3"><v>7</v></c><c r="F2" t="b"><v>1</v></c></row>
<row r="3"><c r="A3" s="1"/></row>
</sheetData></worksheet>"#,
        ),
        ("xl/worksheets/sheet2.xml", "<worksheet><sheetData><row r=\"1\"><c r=\"B1\" t=\"str\"><f>A1</f><v>see\tDeals</v></c></row></sheetData></worksheet>"),
      ],
    );
    let extracted = text_of(&path);
    assert_eq!(extracted.parts, Some(Parts::Sheets(2)));
    assert_eq!(
      extracted.text,
      "## Sheet: Deals\nCustomer\t\tClosed\nContoso\t1200.5\t2024-01-15\t2024-01-15 18:00\t7\tTRUE\n\n## Sheet: Notes & more\n\tsee Deals"
    );
  }

  #[test]
  fn excel_dates_count_as_excel_does() {
    assert_eq!(excel_date(1.0, false).as_deref(), Some("1900-01-01"));
    assert_eq!(excel_date(59.0, false).as_deref(), Some("1900-02-28"));
    assert_eq!(excel_date(61.0, false).as_deref(), Some("1900-03-01"));
    assert_eq!(excel_date(0.5, false).as_deref(), Some("12:00"));
    assert_eq!(excel_date(0.0, true).as_deref(), Some("1904-01-01"));
    assert_eq!(excel_date(-1.0, false), None);
    assert!(is_date_format("yyyy-mm-dd hh:mm") && is_date_format("[$-409]d-mmm") && is_date_format("[h]:mm:ss"));
    assert!(!is_date_format("#,##0.00 \"days\"") && !is_date_format("0.00%") && !is_date_format("[Red]0.0") && !is_date_format("General"));
  }

  #[test]
  fn powerpoint_reads_slides_in_the_order_shown() {
    let slide = |text: &str| format!(r#"<p:sld><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r><a:br/><a:r><a:t>more</a:t></a:r></a:p></p:txBody></p:sld>"#);
    let path = package(
      "Deck.pptx",
      &[
        ("ppt/presentation.xml", r#"<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>"#),
        ("ppt/_rels/presentation.xml.rels", r#"<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>"#),
        ("ppt/slides/slide1.xml", &slide("Second")),
        ("ppt/slides/slide2.xml", &slide("First")),
      ],
    );
    let extracted = text_of(&path);
    assert_eq!(extracted.parts, Some(Parts::Slides(2)));
    assert_eq!(extracted.text, "--- Slide 1 ---\nFirst\nmore\n\n--- Slide 2 ---\nSecond\nmore");
  }

  #[test]
  fn open_documents_read_their_paragraphs_and_tables() {
    let odt = package(
      "Notes.odt",
      &[("content.xml", r#"<office:document-content><office:body><office:text><text:h>Plan</text:h><text:p>Call<text:s text:c="2"/>Ana<text:tab/>today</text:p><text:p/></office:text></office:body></office:document-content>"#)],
    );
    assert_eq!(text_of(&odt).text, "Plan\nCall  Ana\ttoday");
    let ods = package(
      "Budget.ods",
      &[("content.xml", r#"<office:spreadsheet><table:table table:name="Q1"><table:table-row><table:table-cell><text:p>Rent</text:p></table:table-cell><table:table-cell><text:p>900</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>"#)],
    );
    let budget = text_of(&ods);
    assert_eq!((budget.text.as_str(), budget.parts), ("## Sheet: Q1\nRent\t900", Some(Parts::Sheets(1))));
  }

  #[test]
  fn text_files_are_read_in_their_encoding_and_others_have_no_text() {
    let utf8 = temp("tasks.csv");
    std::fs::write(&utf8, b"\xEF\xBB\xBFtitle,done\r\nPick up the car,false\r\n").unwrap();
    assert_eq!(text_of(&utf8).text, "title,done\nPick up the car,false");
    let utf16 = temp("notes.txt");
    let mut bytes = vec![0xFF, 0xFE];
    bytes.extend("Café".encode_utf16().flat_map(u16::to_le_bytes));
    std::fs::write(&utf16, bytes).unwrap();
    assert_eq!(text_of(&utf16).text, "Café");
    let unknown = temp("data.custom");
    std::fs::write(&unknown, b"plain words").unwrap();
    assert_eq!(text_of(&unknown).text, "plain words");
    let binary = temp("blob.custom");
    std::fs::write(&binary, b"\x00\x01\x02").unwrap();
    assert_eq!(extract(&binary).unwrap(), None);
    let pdf = temp("Report.pdf");
    std::fs::write(&pdf, b"%PDF-1.4 all ascii").unwrap();
    assert_eq!(extract(&pdf).unwrap(), None, "a PDF's text comes from the renderer");
    let photo = temp("photo.png");
    std::fs::write(&photo, b"not really").unwrap();
    assert_eq!(extract(&photo).unwrap(), None);
  }

  #[test]
  fn a_damaged_or_outsized_document_says_so() {
    let broken = temp("Broken.docx");
    std::fs::write(&broken, b"not a zip").unwrap();
    assert!(extract(&broken).unwrap_err().contains("damaged"));
    let empty = package("Empty.docx", &[("other.xml", "<x/>")]);
    assert!(extract(&empty).unwrap_err().contains("word/document.xml"));
    let big = package("Big.docx", &[("word/document.xml", &"<w:p><w:r><w:t>words</w:t></w:r></w:p>".repeat(100))]);
    let mut zip = Zip::open(std::fs::File::open(&big).unwrap(), 64, 1_000).unwrap();
    assert!(zip.part("word/document.xml").unwrap_err().contains("too big"));
  }

  #[test]
  fn the_xml_scanner_reads_tags_attributes_and_entities() {
    let tokens: Vec<Tok> = Scan::new(r#"<?xml?><!-- c --><a x="1 &lt; 2"><b/>t&amp;<![CDATA[<raw>]]></a>"#).collect();
    assert_eq!(tokens[0], Tok::Open { name: "a", attrs: r#" x="1 &lt; 2""#, empty: false });
    assert_eq!(tokens[1], Tok::Open { name: "b", attrs: "", empty: true });
    assert_eq!(tokens[2], Tok::Text("t&amp;"));
    assert_eq!(tokens[3], Tok::Text("<raw>"));
    assert_eq!(tokens[4], Tok::Close("a"));
    assert_eq!(attr(r#" r:id="rId1" id="7""#, "id").as_deref(), Some("7"));
    assert_eq!(attr(r#" name='Q&amp;A'"#, "name").as_deref(), Some("Q&A"));
    assert_eq!(unescape("&#x41;&#66;&bogus;&"), "AB&bogus;&");
    assert_eq!(resolve("ppt/slides", "../media/image1.png"), "ppt/media/image1.png");
    assert_eq!(column_of("AB12"), Some(27));
  }
}
