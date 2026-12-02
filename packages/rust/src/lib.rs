//! Stalker's Rust Sensor: Function Coverage per Request Key from `-C instrument-coverage`.
//!
//! ```ignore
//! let coverage = stalker_rust::Coverage::from_env();
//! let app = axum::Router::new().route("/", get(handler)).layer(coverage.layer());
//! ```
//!
//! Build the service with `scripts/stalker-rust-build` (or `RUSTFLAGS="-C instrument-coverage"`)
//! and run it with `STALKER_COVERAGE=1`. A request whose `baggage` carries a Request Key
//! (default `hunt.scenario`, `hunt.step`) resets the profile counters when it starts and
//! dumps them when its handler returns; the executed functions go to rat.
//!
//! The counters are global to the process, so attribution is exact only for one request at a
//! time. The layer enforces that by default (see [`Config::serialize`]).

mod config;
mod convert;
mod key;
mod layer;
mod profile;
mod send;

pub use config::Config;
pub use convert::FunctionRecord;
pub use key::RequestKey;
pub use layer::{CoverageLayer, CoverageService};

use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Whether this binary was built with `-C instrument-coverage`.
pub const INSTRUMENTED: bool = profile::INSTRUMENTED;

#[derive(Clone)]
pub struct Coverage {
    shared: Arc<Shared>,
}

pub(crate) struct Shared {
    pub cfg: Config,
    pub active: bool,
    pub lock: tokio::sync::Mutex<()>,
    /// Requests without a Request Key that are in flight, and how many have ever started.
    /// A keyed request that overlapped one of them is reported with `exact=false`.
    pub unkeyed_inflight: AtomicUsize,
    pub unkeyed_started: AtomicU64,
    pub pending: AtomicUsize,
    pub counter: AtomicU64,
}

impl Coverage {
    /// Reads the `STALKER_*` environment. Inactive unless `STALKER_COVERAGE=1` and the binary
    /// is instrumented; an inactive layer passes requests through untouched.
    pub fn from_env() -> Coverage {
        Coverage::new(Config::from_env())
    }

    pub fn new(cfg: Config) -> Coverage {
        let mut active = cfg.enabled;
        if active && !profile::INSTRUMENTED {
            eprintln!("stalker-rust: STALKER_COVERAGE=1 but this binary was not built with -C instrument-coverage; coverage is off (see scripts/stalker-rust-build)");
            active = false;
        }
        if active {
            // Do not let the runtime also write default.profraw into the working directory at exit.
            profile::redirect_exit_dump(c"/dev/null");
            // Read the (static) coverage map now, so the first measured request does not wait for it.
            let warm = cfg.clone();
            std::thread::spawn(move || {
                if let Some(raw) = profile::dump() {
                    if let Err(e) = convert::convert(&warm, &raw) {
                        eprintln!("stalker-rust: {e}");
                    }
                }
            });
        }
        Coverage {
            shared: Arc::new(Shared {
                cfg,
                active,
                lock: tokio::sync::Mutex::new(()),
                unkeyed_inflight: AtomicUsize::new(0),
                unkeyed_started: AtomicU64::new(0),
                pending: AtomicUsize::new(0),
                counter: AtomicU64::new(0),
            }),
        }
    }

    pub fn is_active(&self) -> bool {
        self.shared.active
    }

    /// A tower layer for axum, hyper or any `http::Request` service.
    pub fn layer(&self) -> CoverageLayer {
        CoverageLayer::new(self.shared.clone())
    }

    /// Wraps any unit of work as one measured request, for frameworks without tower.
    pub async fn measure<F: Future>(&self, key: Option<RequestKey>, fut: F) -> F::Output {
        layer::measure(self.shared.clone(), key, fut).await
    }

    /// Waits until every record taken so far has been sent (relevant with `STALKER_COVERAGE_ASYNC=1`).
    pub async fn flush(&self) {
        while self.shared.pending.load(Ordering::SeqCst) > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

pub(crate) fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}
