//! Raw LLVM profile -> executed functions, using `llvm-profdata` and `llvm-cov`.
//!
//! The coverage map (where each function is) lives in the binary and never changes, so it is
//! read once with `llvm-cov export` and cached. Per request only the counters are read, as
//! the text form of the profile (`llvm-profdata merge -sparse -text`, which leaves out
//! functions that never ran). Counter 0 of a function is its entry count; this was checked
//! against `llvm-cov export` for every function of a real service.

use crate::config::Config;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// One executed function. Line and column are 1-based, as in rat's `function_coverage`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FunctionRecord {
    pub file: String,
    pub name: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub count: u64,
}

/// Where a function is, keyed by its mangled name.
#[derive(Clone, Debug)]
pub(crate) struct Span {
    file: String,
    name: String,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
}

static SEQ: AtomicU64 = AtomicU64::new(0);
static MAP: OnceLock<Mutex<Option<HashMap<String, Span>>>> = OnceLock::new();

/// Functions in the standard library, registry and git crates, the Nix store, vendored
/// code and this crate are left out unless `include_deps` is set.
pub fn is_dependency(path: &str) -> bool {
    ["/rustc/", "/.cargo/registry/", "/.cargo/git/", "/nix/store/", "/vendor/", "stalker-rust/src/", "packages/rust/src/"]
        .iter()
        .any(|p| path.contains(p))
}

pub fn convert(cfg: &Config, profraw: &[u8]) -> Result<Vec<FunctionRecord>, String> {
    let dir = scratch_dir();
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let raw = dir.join(format!("{n}.profraw"));
    let text = dir.join(format!("{n}.proftext"));
    let data = dir.join(format!("{n}.profdata"));
    std::fs::write(&raw, profraw).map_err(|e| format!("write profraw: {e}"))?;
    let result = run(cfg, &raw, &text, &data);
    for f in [&raw, &text, &data] {
        let _ = std::fs::remove_file(f);
    }
    result
}

fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("stalker-rust-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn tool(cmd: &mut Command, what: &Path, hint: &str) -> Result<std::process::Output, String> {
    let out = cmd.output().map_err(|e| format!("{}: {e} (set {hint})", what.display()))?;
    if out.status.success() {
        Ok(out)
    } else {
        Err(format!("{}: {}", what.display(), String::from_utf8_lossy(&out.stderr).trim()))
    }
}

fn run(cfg: &Config, raw: &Path, text: &Path, data: &Path) -> Result<Vec<FunctionRecord>, String> {
    let t0 = Instant::now();
    let merge = |extra: &[&str], out: &Path| {
        tool(
            Command::new(&cfg.llvm_profdata).args(["merge", "-sparse"]).args(extra).arg("-o").arg(out).arg(raw),
            &cfg.llvm_profdata,
            "LLVM_PROFDATA",
        )
    };
    merge(&["-text"], text)?;
    let counts = parse_counts(&std::fs::read_to_string(text).map_err(|e| format!("read proftext: {e}"))?);
    let t1 = Instant::now();

    let cell = MAP.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        merge(&[], data)?;
        let out = tool(
            Command::new(&cfg.llvm_cov).arg("export").arg(format!("-instr-profile={}", data.display())).arg(&cfg.exe),
            &cfg.llvm_cov,
            "LLVM_COV",
        )?;
        let spans = parse_spans(&out.stdout, cfg.include_deps)?;
        debug(&format!("coverage map of {} functions read in {:?} ({} bytes of llvm-cov json)", spans.len(), t1.elapsed(), out.stdout.len()));
        *guard = Some(spans);
    }
    let spans = guard.as_ref().expect("set above");
    let mut out: Vec<FunctionRecord> = counts
        .iter()
        .filter_map(|(name, &count)| {
            let s = spans.get(name)?;
            Some(FunctionRecord {
                file: s.file.clone(),
                name: s.name.clone(),
                line: s.line,
                column: s.column,
                end_line: s.end_line,
                end_column: s.end_column,
                count,
            })
        })
        .collect();
    out.sort_by(|a, b| (&a.file, a.line, a.column, &a.name).cmp(&(&b.file, b.line, b.column, &b.name)));
    debug(&format!("{} executed functions, counters read in {:?}", out.len(), t1 - t0));
    Ok(out)
}

fn debug(msg: &str) {
    if std::env::var_os("STALKER_COVERAGE_DEBUG").is_some() {
        eprintln!("stalker-rust: {msg}");
    }
}

/// Mangled name -> entry count, from `llvm-profdata merge -text`. The format is one block per
/// function: the name, then `# Func Hash:`, `# Num Counters:`, `# Counter Values:` and the
/// counters, one per line, with a blank line between blocks.
pub(crate) fn parse_counts(text: &str) -> HashMap<String, u64> {
    let mut out: HashMap<String, u64> = HashMap::new();
    for block in text.split("\n\n") {
        let mut lines = block.lines().filter(|l| !l.is_empty());
        let Some(name) = lines.next() else { continue };
        if name.starts_with('#') || name == ":ir" || name == ":csir" {
            continue;
        }
        let mut in_counters = false;
        for line in lines {
            if line.starts_with("# Counter Values") {
                in_counters = true;
            } else if in_counters {
                if let Ok(n) = line.trim().parse::<u64>() {
                    if n > 0 {
                        *out.entry(name.to_string()).or_default() += n;
                    }
                }
                break; // counter 0 is the entry count
            }
        }
    }
    out
}

#[derive(Deserialize)]
struct Export {
    data: Vec<ExportData>,
}

#[derive(Deserialize)]
struct ExportData {
    functions: Vec<ExportFunction>,
}

#[derive(Deserialize)]
struct ExportFunction {
    filenames: Vec<String>,
    name: String,
    // [line_start, col_start, line_end, col_end, count, file_id, expanded_file_id, kind]
    regions: Vec<[u64; 8]>,
}

/// Parses `llvm-cov export` JSON into the span of every function (executed or not).
pub(crate) fn parse_spans(json: &[u8], include_deps: bool) -> Result<HashMap<String, Span>, String> {
    let export: Export = serde_json::from_slice(json).map_err(|e| format!("llvm-cov json: {e}"))?;
    let functions = &export.data.first().ok_or("llvm-cov json: no data")?.functions;
    let mut out = HashMap::new();
    for f in functions {
        let Some(file) = f.filenames.first() else { continue };
        if !include_deps && is_dependency(file) {
            continue;
        }
        // Kind 0 is a code region; the function's own span is the earliest, widest one in its file.
        let mut span: Option<(u32, u32, u32, u32)> = None;
        for r in &f.regions {
            if r[5] != 0 || r[7] != 0 {
                continue;
            }
            let cand = (r[0] as u32, r[1] as u32, r[2] as u32, r[3] as u32);
            span = Some(match span {
                None => cand,
                Some(s) if (cand.0, cand.1) < (s.0, s.1) || ((cand.0, cand.1) == (s.0, s.1) && (cand.2, cand.3) > (s.2, s.3)) => cand,
                Some(s) => s,
            });
        }
        let Some((line, column, end_line, end_column)) = span else { continue };
        out.insert(f.name.clone(), Span { file: file.clone(), name: demangle(&f.name), line, column, end_line, end_column });
    }
    Ok(out)
}

fn demangle(name: &str) -> String {
    // Coverage names can carry a `file.rs:` prefix for non-generic private functions.
    let name = name.rsplit_once(':').filter(|(_, rest)| rest.starts_with("_R") || rest.starts_with("_ZN")).map_or(name, |(_, r)| r);
    format!("{:#}", rustc_demangle::demangle(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_pick_the_functions_widest_region() {
        let json = br#"{"data":[{"functions":[
          {"count":2,"filenames":["/app/src/a.rs"],"name":"_RNvCs1_3app3pay",
           "regions":[[12,5,14,6,2,0,0,0],[10,1,20,2,2,0,0,0]]},
          {"count":0,"filenames":["/home/u/.cargo/registry/src/x/lib.rs"],"name":"dep","regions":[[1,1,2,2,0,0,0,0]]}
        ]}]}"#;
        let s = parse_spans(json, false).unwrap();
        assert_eq!(s.len(), 1);
        let p = &s["_RNvCs1_3app3pay"];
        assert_eq!((p.line, p.column, p.end_line, p.end_column), (10, 1, 20, 2));
        assert_eq!(p.name, "app::pay");
        assert_eq!(parse_spans(json, true).unwrap().len(), 2);
    }

    #[test]
    fn counts_come_from_counter_zero_of_text_profiles() {
        let text = "_RNvCs1_3app3pay\n# Func Hash:\n123\n# Num Counters:\n3\n# Counter Values:\n7\n0\n5\n\nother\n# Func Hash:\n9\n# Num Counters:\n1\n# Counter Values:\n0\n\n";
        let c = parse_counts(text);
        assert_eq!(c.get("_RNvCs1_3app3pay"), Some(&7));
        assert!(!c.contains_key("other"));
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_spans(b"nope", false).is_err());
        assert!(parse_spans(b"{}", false).is_err());
    }

    #[test]
    fn dependency_paths() {
        assert!(is_dependency("/home/u/.cargo/registry/src/index/axum-0.8/src/lib.rs"));
        assert!(is_dependency("/rustc/abc/library/core/src/ops.rs"));
        assert!(!is_dependency("/home/u/project/src/main.rs"));
    }
}
