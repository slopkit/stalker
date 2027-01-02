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

/// Every counter of every function that has run, by mangled name and structure hash.
pub(crate) type Counters = HashMap<(String, String), Vec<u64>>;

static SEQ: AtomicU64 = AtomicU64::new(0);
static MAP: OnceLock<Mutex<Option<HashMap<String, Span>>>> = OnceLock::new();

/// Functions in the standard library, registry and git crates, the Nix store, vendored
/// code and this crate are left out unless `include_deps` is set.
pub fn is_dependency(path: &str) -> bool {
    ["/rustc/", "/.cargo/registry/", "/.cargo/git/", "/nix/store/", "/vendor/", "stalker-rust/src/", "packages/rust/src/"]
        .iter()
        .any(|p| path.contains(p))
}

/// The functions in a raw profile, for counters that were zero when the window started.
pub fn convert(cfg: &Config, profraw: &[u8]) -> Result<Vec<FunctionRecord>, String> {
    with_profile(cfg, profraw, |p| {
        let counts = parse_counts(&p.text()?);
        p.records(&counts)
    })
}

/// The functions that ran since `before`, and the counters to compare the next profile with.
pub(crate) fn ran_since(cfg: &Config, before: &Counters, profraw: &[u8]) -> Result<(Vec<FunctionRecord>, Counters), String> {
    with_profile(cfg, profraw, |p| {
        let now = parse_counters(&p.text()?);
        Ok((p.records(&changed(before, &now))?, now))
    })
}

/// Reads the coverage map of the binary, which every conversion needs, if that was not done yet.
pub(crate) fn read_map(cfg: &Config, profraw: &[u8]) -> Result<(), String> {
    with_profile(cfg, profraw, |p| p.records(&HashMap::new()).map(drop))
}

/// A raw profile on disk, where the LLVM tools can read it.
struct Profile<'a> {
    cfg: &'a Config,
    raw: PathBuf,
    text: PathBuf,
    data: PathBuf,
}

fn with_profile<T>(cfg: &Config, profraw: &[u8], read: impl FnOnce(&Profile) -> Result<T, String>) -> Result<T, String> {
    let dir = scratch_dir();
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let file = |kind: &str| dir.join(format!("{n}.{kind}"));
    let p = Profile { cfg, raw: file("profraw"), text: file("proftext"), data: file("profdata") };
    let result = std::fs::write(&p.raw, profraw).map_err(|e| format!("write profraw: {e}")).and_then(|()| read(&p));
    for f in [&p.raw, &p.text, &p.data] {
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

impl Profile<'_> {
    fn merge(&self, extra: &[&str], out: &Path) -> Result<std::process::Output, String> {
        let tools = &self.cfg.llvm_profdata;
        tool(
            Command::new(tools).args(["merge", "-sparse"]).args(extra).arg("-o").arg(out).arg(&self.raw),
            tools,
            "LLVM_PROFDATA",
        )
    }

    /// The counters of the functions that ran, as `llvm-profdata` writes them.
    fn text(&self) -> Result<String, String> {
        let t = Instant::now();
        self.merge(&["-text"], &self.text)?;
        let text = std::fs::read_to_string(&self.text).map_err(|e| format!("read proftext: {e}"))?;
        debug(&format!("counters read in {:?}", t.elapsed()));
        Ok(text)
    }

    /// Where each function in `counts` is. Names outside the map are dependencies.
    fn records(&self, counts: &HashMap<String, u64>) -> Result<Vec<FunctionRecord>, String> {
        let cell = MAP.get_or_init(|| Mutex::new(None));
        let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let t = Instant::now();
            self.merge(&[], &self.data)?;
            let out = tool(
                Command::new(&self.cfg.llvm_cov).arg("export").arg(format!("-instr-profile={}", self.data.display())).arg(&self.cfg.exe),
                &self.cfg.llvm_cov,
                "LLVM_COV",
            )?;
            let exported = t.elapsed();
            let spans = parse_spans(&out.stdout, self.cfg.include_deps)?;
            debug(&format!(
                "coverage map of {} functions read in {:?} (llvm-cov took {exported:?} for {} bytes)",
                spans.len(),
                t.elapsed(),
                out.stdout.len()
            ));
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
        debug(&format!("{} executed functions", out.len()));
        Ok(out)
    }
}

pub(crate) fn debug(msg: &str) {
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

/// All counters of `llvm-profdata merge -text`, whose format is described at [`parse_counts`].
pub(crate) fn parse_counters(text: &str) -> Counters {
    let mut out = Counters::new();
    for block in text.split("\n\n") {
        let mut lines = block.lines().filter(|l| !l.is_empty() && !l.starts_with(':'));
        let (Some(name), Some("# Func Hash:"), Some(hash)) = (lines.next(), lines.next(), lines.next()) else { continue };
        let values = lines.skip_while(|l| !l.starts_with("# Counter Values")).skip(1);
        let counters = values.map_while(|l| l.trim().parse().ok()).collect();
        out.insert((name.to_string(), hash.to_string()), counters);
    }
    out
}

/// Mangled name -> entries, for each function with any counter that moved.
///
/// The entry counter alone is not enough: an async function that waits in a loop, such as a worker
/// on a queue, is entered once, however often it goes round. It counts as 1 then. A counter can
/// also go back a little, when two threads write it at once.
pub(crate) fn changed(before: &Counters, now: &Counters) -> HashMap<String, u64> {
    let mut out: HashMap<String, u64> = HashMap::new();
    for (function, counters) in now {
        let old = before.get(function);
        let moved = counters.iter().enumerate().any(|(i, n)| *n != old.and_then(|o| o.get(i)).copied().unwrap_or(0));
        if moved {
            let entered = old.and_then(|o| o.first()).copied().unwrap_or(0);
            let entries = counters.first().copied().unwrap_or(0).saturating_sub(entered).max(1);
            *out.entry(function.0.clone()).or_default() += entries;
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
    fn a_function_ran_when_any_of_its_counters_moved() {
        let text = |worker: &str, other: u32| {
            format!(":ir\nworker\n# Func Hash:\n123\n# Num Counters:\n3\n# Counter Values:\n{worker}\n\nother\n# Func Hash:\n9\n# Num Counters:\n1\n# Counter Values:\n{other}\n\n")
        };
        let first = parse_counters(&text("1\n1\n0", 4));
        assert_eq!(first[&("worker".to_string(), "123".to_string())], [1, 1, 0]);
        assert_eq!(changed(&Counters::new(), &first), HashMap::from([("worker".into(), 1), ("other".into(), 4)]));
        // The worker went round its loop: it was not entered again, but it ran.
        let second = parse_counters(&text("1\n2\n1", 4));
        assert_eq!(changed(&first, &second), HashMap::from([("worker".into(), 1)]));
        // Two threads wrote the counter at once, and the older value won.
        let third = parse_counters(&text("1\n2\n1", 3));
        assert_eq!(changed(&second, &third), HashMap::from([("other".into(), 1)]));
        assert!(changed(&third, &third).is_empty());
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
