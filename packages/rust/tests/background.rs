//! `STALKER_COVERAGE_BACKGROUND=1`: everything that ran belongs to the Request Key that was current.
//!
//! The counters belong to the process, so these tests run one at a time, and each has functions of
//! its own. What a test before it ran is in the startup window of its Sensor.

mod common;

use common::{config, coverage, request, Rat};
use std::sync::Arc;
use std::time::Duration;
use stalker_rust::{Config, Coverage, RequestKey};
use tokio::sync::{mpsc, Barrier, Mutex, MutexGuard, Notify};
use tower_layer::Layer;
use tower_service::Service;

const STARTUP: &str = "stalker.window=startup";
const A: &str = "hunt.scenario=a";
const B: &str = "hunt.scenario=b";

/// One test at a time, and none in a build without counters.
async fn alone() -> Option<MutexGuard<'static, ()>> {
    static ONE: Mutex<()> = Mutex::const_new(());
    if stalker_rust::INSTRUMENTED { Some(ONE.lock().await) } else { None }
}

/// Delivers only when a key changes or a test asks.
fn quiet(rat: &Rat) -> Config {
    let mut cfg = config(rat);
    cfg.background_work = true;
    cfg.idle = Duration::from_secs(3600);
    cfg
}

fn key(scenario: &str) -> Option<RequestKey> {
    Some(RequestKey::new(vec![("hunt.scenario".into(), scenario.into())], None))
}

async fn ms(n: u64) {
    tokio::time::sleep(Duration::from_millis(n)).await;
}

macro_rules! functions {
    ($($name:ident)*) => { $(#[inline(never)] fn $name() {})* };
}

functions!(at_start spawned_by_a handler_of_b);

#[tokio::test(flavor = "multi_thread")]
async fn a_task_that_outlives_its_response_belongs_to_the_key_of_the_request() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    at_start();
    let mut service = coverage.layer().layer(tower::service_fn(|r: http::Request<()>| async move {
        if r.headers()["baggage"] == A {
            tokio::spawn(async {
                ms(100).await;
                spawned_by_a();
            });
        } else {
            handler_of_b();
        }
        Ok::<_, ()>(())
    }));
    service.call(request("a")).await.unwrap();
    assert!(rat.records(A).is_empty(), "the response does not wait for a delivery");
    ms(300).await;
    service.call(request("b")).await.unwrap();
    assert!(coverage.flush().await);

    let (startup, a, b) = (rat.functions(STARTUP), rat.functions(A), rat.functions(B));
    assert!(startup.contains("at_start"), "{startup:?}");
    assert!(a.contains("spawned_by_a"), "{a:?}");
    assert!(b.contains("handler_of_b"), "{b:?}");
    assert!(!a.contains("at_start") && !a.contains("handler_of_b"), "{a:?}");
    assert!(!b.contains("at_start") && !b.contains("spawned_by_a"), "{b:?}");
    for record in rat.records(A) {
        assert_eq!(record["exact"], false);
        assert_eq!(record["scenario"], "a");
        assert!(record["traceId"].is_null(), "a window holds many traces");
    }
}

functions!(job);

async fn queue_worker(mut jobs: mpsc::Receiver<()>) {
    while jobs.recv().await.is_some() {
        job();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worker_from_before_the_first_key_is_seen_again_when_it_works() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let (queue, jobs) = mpsc::channel(1);
    tokio::spawn(queue_worker(jobs));
    ms(50).await;
    let coverage = coverage(quiet(&rat));
    coverage.measure(key("a"), async { queue.send(()).await.unwrap() }).await;
    ms(50).await;
    coverage.measure(key("b"), async {}).await;
    assert!(coverage.flush().await);
    // It is not entered again, it goes round its loop.
    for function in ["job", "queue_worker::{closure#0}"] {
        assert!(rat.functions(A).contains(function), "{function} in {:?}", rat.functions(A));
        assert!(!rat.functions(B).contains(function));
    }
}

functions!(without_key);

#[tokio::test(flavor = "multi_thread")]
async fn a_request_without_a_key_belongs_to_the_current_one() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    coverage.measure(key("a"), async {}).await;
    coverage.measure(None, async { without_key() }).await;
    coverage.measure(key("b"), async {}).await;
    assert!(coverage.flush().await);
    assert!(rat.functions(A).contains("without_key"));
    assert!(!rat.functions(B).contains("without_key"));
}

functions!(end_of_long_request);

#[tokio::test(flavor = "multi_thread")]
async fn a_request_that_spans_a_change_of_key_keeps_all_it_ran() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    let go = Arc::new(Notify::new());
    let (sensor, wait) = (coverage.clone(), go.clone());
    let long = tokio::spawn(async move {
        let handler = async {
            wait.notified().await;
            end_of_long_request();
        };
        sensor.measure(key("a"), handler).await
    });
    ms(50).await;
    coverage.measure(key("b"), async {}).await;
    go.notify_one();
    long.await.unwrap();
    assert!(coverage.flush().await);
    // Nobody can tell whose it is now, so both have it.
    assert!(rat.functions(A).contains("end_of_long_request"));
    assert!(rat.functions(B).contains("end_of_long_request"));
}

functions!(background_of_b);

#[tokio::test(flavor = "multi_thread")]
async fn a_late_request_does_not_take_the_background_work_of_the_current_key() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    coverage.measure(key("a"), async {}).await;
    coverage
        .measure(key("b"), async {
            tokio::spawn(async {
                ms(100).await;
                background_of_b();
            });
        })
        .await;
    coverage.measure(key("a"), async {}).await;
    ms(200).await;
    assert!(coverage.flush().await);
    assert!(rat.functions(B).contains("background_of_b"));
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_of_one_key_run_at_once() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    let both = Barrier::new(2);
    let request = || coverage.measure(key("a"), async { both.wait().await });
    tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(request(), request()) })
        .await
        .expect("they wait for each other, so one after the other never ends");
}

functions!(soon much_later);

#[tokio::test(flavor = "multi_thread")]
async fn an_idle_service_delivers_by_itself_and_looks_again_later() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let mut cfg = quiet(&rat);
    cfg.idle = Duration::from_millis(100);
    let coverage = coverage(cfg);
    coverage.measure(key("a"), async { soon() }).await;
    rat.wait_for(A, "soon").await;
    much_later();
    rat.wait_for(A, "much_later").await;
}

functions!(while_rat_was_away after_rat_came_back);

#[tokio::test(flavor = "multi_thread")]
async fn what_rat_refused_is_sent_again_with_the_next_window() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    coverage.measure(key("a"), async {}).await;
    assert!(coverage.flush().await);
    rat.refuse(true);
    coverage.measure(key("a"), async { while_rat_was_away() }).await;
    assert!(!coverage.flush().await, "not everything is in rat");
    rat.refuse(false);
    coverage.measure(key("b"), async { after_rat_came_back() }).await;
    assert!(coverage.flush().await);
    assert!(rat.functions(A).contains("while_rat_was_away"));
    assert!(rat.functions(B).contains("after_rat_came_back"));
}

functions!(before_the_flush);

#[tokio::test(flavor = "multi_thread")]
async fn a_request_can_ask_for_everything_before_it() {
    let Some(_alone) = alone().await else { return };
    let rat = Rat::start();
    let coverage = coverage(quiet(&rat));
    let flush = || http::Request::builder().header("baggage", "stalker.flush=1").body(()).unwrap();
    // Through the layer, and through the function for middleware without tower.
    let mut service = coverage.layer().layer(tower::service_fn(|_: http::Request<()>| async { Ok::<_, ()>(()) }));
    coverage.measure_request(request("a").headers(), async { before_the_flush() }).await;
    assert!(rat.records(A).is_empty());
    service.call(flush()).await.unwrap();
    assert!(rat.functions(A).contains("before_the_flush"));

    coverage.measure_request(request("b").headers(), async { before_the_flush() }).await;
    coverage.measure_request(flush().headers(), async {}).await;
    assert!(rat.functions(B).contains("before_the_flush"));
}

functions!(just_before_exit);

/// Runs this test program once more, as a service that ends without a flush.
#[tokio::test(flavor = "multi_thread")]
async fn a_process_that_exits_delivers_first() {
    let Some(_alone) = alone().await else { return };
    if std::env::var_os("STALKER_TEST_EXIT").is_some() {
        let coverage = Coverage::from_env();
        coverage.measure(key("a"), async { just_before_exit() }).await;
        std::process::exit(0);
    }
    let rat = Rat::start();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "a_process_that_exits_delivers_first"])
        .env("STALKER_TEST_EXIT", "1")
        .env("STALKER_COVERAGE", "1")
        .env("STALKER_COVERAGE_BACKGROUND", "1")
        .env("STALKER_ENDPOINT", &rat.url)
        .status()
        .unwrap();
    assert!(status.success());
    assert!(rat.functions(A).contains("just_before_exit"));
}
