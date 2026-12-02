use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use stalker_rust::{Config, Coverage};
use tower_layer::Layer;
use tower_service::Service;

#[derive(Clone)]
struct Echo;

impl Service<http::Request<()>> for Echo {
    type Response = &'static str;
    type Error = ();
    type Future = Pin<Box<dyn Future<Output = Result<&'static str, ()>> + Send>>;
    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
        Poll::Ready(Ok(()))
    }
    fn call(&mut self, _: http::Request<()>) -> Self::Future {
        Box::pin(async { Ok("done") })
    }
}

#[tokio::test]
async fn disabled_layer_passes_requests_through() {
    let mut cfg = Config::from_env();
    cfg.enabled = false;
    let coverage = Coverage::new(cfg);
    assert!(!coverage.is_active());
    let mut svc = coverage.layer().layer(Echo);
    let req = http::Request::builder().header("baggage", "hunt.scenario=a").body(()).unwrap();
    assert_eq!(svc.call(req).await, Ok("done"));
}

#[tokio::test]
async fn enabled_but_not_instrumented_stays_off() {
    if stalker_rust::INSTRUMENTED {
        return;
    }
    let mut cfg = Config::from_env();
    cfg.enabled = true;
    assert!(!Coverage::new(cfg).is_active());
}
