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
//! time. The layer enforces that by default (see [`Config::serialize`]). Work outside requests is
//! dropped, unless [`Config::background_work`] gives it to the Request Key that was current.

mod background;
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
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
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
    /// A record could not be delivered.
    pub lost: AtomicBool,
    /// Set with [`Config::background_work`], and then used instead of all of the above.
    pub background: Option<background::Background>,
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
        let background_work = active && cfg.background_work;
        if active {
            // Do not let the runtime also write default.profraw into the working directory at exit.
            profile::redirect_exit_dump(c"/dev/null");
        }
        if active && !background_work {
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
        let background = background_work.then(|| background::Background::start(&cfg));
        Coverage {
            shared: Arc::new(Shared {
                cfg,
                active,
                lock: tokio::sync::Mutex::new(()),
                unkeyed_inflight: AtomicUsize::new(0),
                unkeyed_started: AtomicU64::new(0),
                pending: AtomicUsize::new(0),
                lost: AtomicBool::new(false),
                background,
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

    /// Runs one request of a server or middleware without tower: `next` is its handler, which must not
    /// have started yet. The same as what [`Coverage::layer`] does, `stalker.flush` included.
    pub fn measure_request<F: Future>(&self, headers: &http::HeaderMap, next: F) -> impl Future<Output = F::Output> + use<F> {
        let shared = self.shared.clone();
        let key = shared.active.then(|| RequestKey::from_headers(headers, &shared.cfg.keys)).flatten();
        let flush = shared.background.clone().filter(|_| key::asks_for_flush(headers));
        async move {
            if let Some(background) = flush {
                background.flush().await;
            }
            layer::measure(shared, key, next).await
        }
    }

    /// Runs any unit of work as one request with this key, such as a message from a queue.
    pub async fn measure<F: Future>(&self, key: Option<RequestKey>, fut: F) -> F::Output {
        layer::measure(self.shared.clone(), key, fut).await
    }

    /// Waits until everything that ran so far is in rat. False when some of it is not: stderr says why.
    /// With [`Config::background_work`] this takes what ran until now, Background Work included.
    pub async fn flush(&self) -> bool {
        if let Some(background) = &self.shared.background {
            return background.flush().await;
        }
        while self.shared.pending.load(Ordering::SeqCst) > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        !self.shared.lost.load(Ordering::SeqCst)
    }
}

/// What to send to rat's `/v1/coverage` for the functions that ran for `key`.
pub(crate) fn bodies(cfg: &Config, key: &RequestKey, functions: &[FunctionRecord], exact: bool) -> Vec<String> {
    static SENT: AtomicU64 = AtomicU64::new(0);
    let text = key.text();
    let prefix = format!("rust-{}-{}-{}", std::process::id(), now_ms(), SENT.fetch_add(1, Ordering::SeqCst));
    let d = send::Delivery {
        service: &cfg.service,
        trace_id: key.trace_id.as_deref(),
        request_key: &text,
        scenario: key.get("hunt.scenario"),
        step: key.get("hunt.step"),
        exact,
        time_unix_ms: now_ms(),
        message_prefix: &prefix,
    };
    send::bodies(&d, functions)
}

pub(crate) fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}
