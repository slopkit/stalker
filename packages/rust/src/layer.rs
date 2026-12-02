use crate::key::RequestKey;
use crate::{convert, now_ms, profile, send, Shared};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll};
use tower_layer::Layer;
use tower_service::Service;

#[derive(Clone)]
pub struct CoverageLayer {
    shared: Arc<Shared>,
}

impl CoverageLayer {
    pub(crate) fn new(shared: Arc<Shared>) -> Self {
        CoverageLayer { shared }
    }
}

impl<S> Layer<S> for CoverageLayer {
    type Service = CoverageService<S>;
    fn layer(&self, inner: S) -> CoverageService<S> {
        CoverageService { inner, shared: self.shared.clone() }
    }
}

#[derive(Clone)]
pub struct CoverageService<S> {
    inner: S,
    shared: Arc<Shared>,
}

type BoxFuture<T, E> = Pin<Box<dyn Future<Output = Result<T, E>> + Send>>;

impl<S, B> Service<http::Request<B>> for CoverageService<S>
where
    S: Service<http::Request<B>> + Clone + Send + 'static,
    S::Future: Send + 'static,
    S::Response: Send + 'static,
    S::Error: Send + 'static,
    B: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = BoxFuture<S::Response, S::Error>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), S::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: http::Request<B>) -> Self::Future {
        // Use the instance that was made ready, leave a clone behind (tower's contract).
        let clone = self.inner.clone();
        let mut inner = std::mem::replace(&mut self.inner, clone);
        if !self.shared.active {
            return Box::pin(inner.call(req));
        }
        let key = RequestKey::from_headers(req.headers(), &self.shared.cfg.keys);
        let shared = self.shared.clone();
        Box::pin(measure(shared, key, inner.call(req)))
    }
}

struct Unkeyed<'a>(&'a Shared);

impl<'a> Unkeyed<'a> {
    fn enter(shared: &'a Shared) -> Self {
        shared.unkeyed_started.fetch_add(1, Ordering::SeqCst);
        shared.unkeyed_inflight.fetch_add(1, Ordering::SeqCst);
        Unkeyed(shared)
    }
}

impl Drop for Unkeyed<'_> {
    fn drop(&mut self) {
        self.0.unkeyed_inflight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Runs one request. Keyed requests reset the counters, run, dump and deliver; unkeyed
/// requests only register themselves so an overlapping keyed request is marked inexact.
pub(crate) async fn measure<F: Future>(shared: Arc<Shared>, key: Option<RequestKey>, fut: F) -> F::Output {
    if !shared.active {
        return fut.await;
    }
    let Some(key) = key else {
        let _guard = Unkeyed::enter(&shared);
        return fut.await;
    };
    let guard = if shared.cfg.serialize { Some(shared.lock.lock().await) } else { None };
    let started_before = shared.unkeyed_started.load(Ordering::SeqCst);
    let mut exact = shared.unkeyed_inflight.load(Ordering::SeqCst) == 0;
    profile::reset();
    let out = fut.await;
    let raw = profile::dump();
    exact &= shared.unkeyed_inflight.load(Ordering::SeqCst) == 0
        && shared.unkeyed_started.load(Ordering::SeqCst) == started_before;
    // Without the lock a second keyed request may have overlapped: its reset zeroed our counters.
    if !shared.cfg.serialize {
        exact = false;
    }
    drop(guard);
    let Some(raw) = raw else {
        eprintln!("stalker-rust: could not read the profile counters");
        return out;
    };
    let id = shared.counter.fetch_add(1, Ordering::SeqCst);
    shared.pending.fetch_add(1, Ordering::SeqCst);
    let s = shared.clone();
    let task = tokio::task::spawn_blocking(move || {
        deliver(&s, &key, &raw, exact, id);
        s.pending.fetch_sub(1, Ordering::SeqCst);
    });
    if !shared.cfg.background {
        let _ = task.await;
    }
    out
}

fn deliver(shared: &Shared, key: &RequestKey, raw: &[u8], exact: bool, id: u64) {
    let cfg = &shared.cfg;
    let functions = match convert::convert(cfg, raw) {
        Ok(f) => f,
        Err(e) => return eprintln!("stalker-rust: {e}"),
    };
    let text = key.text();
    let prefix = format!("rust-{}-{}-{id}", std::process::id(), now_ms());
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
    for body in send::bodies(&d, &functions) {
        if let Err(e) = send::post(cfg, "/v1/coverage", &body) {
            eprintln!("stalker-rust: {e}");
            return;
        }
    }
}
