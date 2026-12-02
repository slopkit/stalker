// A product with one line of Stalker in it: `.layer(coverage.layer())`. Build it with
//   packages/rust/scripts/stalker-rust-build --manifest-path examples/rust-server/Cargo.toml
// and run it with STALKER_COVERAGE=1 (see docs/rust.md).
use axum::{routing::get, Router};

// Two code paths that only run for their own route, so Function Coverage can tell them apart.
#[inline(never)]
fn only_in_a() -> &'static str {
    "a"
}

#[inline(never)]
fn only_in_b() -> &'static str {
    "b"
}

#[tokio::main]
async fn main() {
    let coverage = stalker_rust::Coverage::from_env();
    if coverage.is_active() {
        eprintln!("function coverage on");
    }
    let app = Router::new()
        .route("/path-a", get(|| async { only_in_a() }))
        .route("/path-b", get(|| async { only_in_b() }))
        .route("/health", get(|| async { "ok" }))
        .layer(coverage.layer());
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".into());
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await.unwrap();
    eprintln!("listening {port}");
    axum::serve(listener, app).await.unwrap();
}
