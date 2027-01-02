use std::path::PathBuf;
use std::time::Duration;

/// Settings, all of which have an environment variable (the same names the Node Sensor uses).
#[derive(Clone, Debug)]
pub struct Config {
    /// `STALKER_COVERAGE=1`. Off means the layer passes requests through untouched.
    pub enabled: bool,
    /// `STALKER_ENDPOINT`, the base URL of rat. Only `http://` is supported.
    pub endpoint: String,
    /// `STALKER_WRITE_KEY`, sent as Basic auth when set.
    pub write_key: Option<String>,
    /// `OTEL_SERVICE_NAME`; default is the executable's file name.
    pub service: String,
    /// `STALKER_COVERAGE_KEYS`: the baggage entries that make up a Request Key.
    pub keys: Vec<String>,
    /// `STALKER_COVERAGE_SERIALIZE` (default on): measured requests run one at a time.
    pub serialize: bool,
    /// `STALKER_COVERAGE_ASYNC=1`: answer the request before the records are sent.
    /// Default is to send first, so rat has the records when the response arrives.
    pub send_after_response: bool,
    /// `STALKER_COVERAGE_BACKGROUND=1`: Background Work counts too. What ran belongs to the Request
    /// Key that was current, no request waits, and `serialize` and `send_after_response` have no effect.
    pub background_work: bool,
    /// `STALKER_COVERAGE_IDLE_MS`: with `background_work`, deliver after this long without a keyed request.
    pub idle: Duration,
    /// `STALKER_COVERAGE_DEPS=1` keeps functions from dependencies and the standard library.
    pub include_deps: bool,
    /// `LLVM_PROFDATA` / `LLVM_COV`, else the `PATH`.
    pub llvm_profdata: PathBuf,
    pub llvm_cov: PathBuf,
    /// The instrumented binary (default: the running executable).
    pub exe: PathBuf,
}

fn flag(name: &str, default: bool) -> bool {
    match std::env::var(name).ok().as_deref() {
        Some("1") | Some("true") => true,
        Some("0") | Some("false") => false,
        _ => default,
    }
}

impl Config {
    pub fn from_env() -> Config {
        let exe = std::env::current_exe().unwrap_or_default();
        let service = std::env::var("OTEL_SERVICE_NAME")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| exe.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "rust-service".into());
        let keys = std::env::var("STALKER_COVERAGE_KEYS")
            .unwrap_or_else(|_| "hunt.scenario,hunt.step".into())
            .split(',')
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect();
        Config {
            enabled: flag("STALKER_COVERAGE", false),
            endpoint: std::env::var("STALKER_ENDPOINT").unwrap_or_else(|_| "http://127.0.0.1:7410".into()),
            write_key: std::env::var("STALKER_WRITE_KEY").ok().filter(|k| !k.is_empty()),
            service,
            keys,
            serialize: flag("STALKER_COVERAGE_SERIALIZE", true),
            send_after_response: flag("STALKER_COVERAGE_ASYNC", false),
            background_work: flag("STALKER_COVERAGE_BACKGROUND", false),
            idle: std::env::var("STALKER_COVERAGE_IDLE_MS")
                .ok()
                .and_then(|ms| ms.parse().ok())
                .filter(|ms| *ms > 0)
                .map_or(Duration::from_secs(1), Duration::from_millis),
            include_deps: flag("STALKER_COVERAGE_DEPS", false),
            llvm_profdata: std::env::var_os("LLVM_PROFDATA").map(PathBuf::from).unwrap_or_else(|| "llvm-profdata".into()),
            llvm_cov: std::env::var_os("LLVM_COV").map(PathBuf::from).unwrap_or_else(|| "llvm-cov".into()),
            exe,
        }
    }
}
