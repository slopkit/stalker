//! Without `STALKER_COVERAGE_BACKGROUND`: one request at a time, and only what its handler did.

mod common;

use common::{config, coverage, request, Rat};
use std::time::Duration;
use tower_layer::Layer;
use tower_service::Service;

#[inline(never)]
fn in_handler() {}

#[inline(never)]
fn after_response() {}

#[inline(never)]
fn other_handler() {}

#[tokio::test(flavor = "multi_thread")]
async fn work_after_the_response_is_dropped() {
    if !stalker_rust::INSTRUMENTED {
        return;
    }
    let rat = Rat::start();
    let coverage = coverage(config(&rat));
    let mut service = coverage.layer().layer(tower::service_fn(|r: http::Request<()>| async move {
        if r.headers()["baggage"] == "hunt.scenario=a" {
            in_handler();
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                after_response();
            });
        } else {
            other_handler();
        }
        Ok::<_, ()>(())
    }));
    service.call(request("a")).await.unwrap();
    // Delivered before the response, without a flush.
    let a = rat.functions("hunt.scenario=a");
    assert!(a.contains("in_handler"), "{a:?}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    service.call(request("b")).await.unwrap();
    let b = rat.functions("hunt.scenario=b");
    assert!(b.contains("other_handler") && !b.contains("in_handler"), "{b:?}");
    for key in ["hunt.scenario=a", "hunt.scenario=b"] {
        assert!(!rat.functions(key).contains("after_response"));
        for record in rat.records(key) {
            assert_eq!(record["exact"], true);
            assert_eq!(record["traceId"], "0af7651916cd43dd8448eb211c80319c");
        }
    }
}
