//! A rat that only remembers what it was sent, and a request that carries a Request Key.
//! The tests that use it need an Instrumented Build: `test/instrumented.sh`.
#![allow(dead_code)]

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use stalker_rust::{Config, Coverage};

pub struct Rat {
    pub url: String,
    records: Arc<Mutex<Vec<Value>>>,
    refuses: Arc<AtomicBool>,
}

impl Rat {
    pub fn start() -> Rat {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let rat = Rat { url, records: Arc::default(), refuses: Arc::default() };
        let (records, refuses) = (rat.records.clone(), rat.refuses.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = BufReader::new(stream.unwrap());
                let mut size = 0;
                loop {
                    let mut line = String::new();
                    stream.read_line(&mut line).unwrap();
                    if let Some(n) = line.strip_prefix("Content-Length: ") {
                        size = n.trim().parse().unwrap();
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                }
                let mut body = vec![0; size];
                stream.read_exact(&mut body).unwrap();
                let refused = refuses.load(Ordering::SeqCst) || size > 32 * 1024;
                if !refused {
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    records.lock().unwrap().extend(body["coverage"].as_array().unwrap().iter().cloned());
                }
                let status = if refused { "503 Service Unavailable" } else { "200 OK" };
                write!(stream.get_mut(), "HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").unwrap();
            }
        });
        rat
    }

    pub fn refuse(&self, yes: bool) {
        self.refuses.store(yes, Ordering::SeqCst);
    }

    pub fn records(&self, key: &str) -> Vec<Value> {
        self.records.lock().unwrap().iter().filter(|r| r["requestKey"] == key).cloned().collect()
    }

    /// The names, without their path, of the functions filed under a Request Key.
    pub fn functions(&self, key: &str) -> BTreeSet<String> {
        let name = |f: &Value| f["name"].as_str().unwrap().split_once("::").unwrap().1.to_string();
        self.records(key).iter().flat_map(|r| r["functions"].as_array().unwrap().iter().map(name).collect::<Vec<_>>()).collect()
    }

    pub async fn wait_for(&self, key: &str, function: &str) {
        let start = Instant::now();
        while !self.functions(key).contains(function) {
            assert!(start.elapsed() < Duration::from_secs(20), "{function} never came for {key}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

pub fn config(rat: &Rat) -> Config {
    let mut cfg = Config::from_env();
    cfg.enabled = true;
    cfg.endpoint = rat.url.clone();
    cfg.keys = vec!["hunt.scenario".into()];
    cfg
}

pub fn coverage(cfg: Config) -> Coverage {
    let coverage = Coverage::new(cfg);
    assert!(coverage.is_active());
    coverage
}

pub fn request(scenario: &str) -> http::Request<()> {
    http::Request::builder()
        .header("baggage", format!("hunt.scenario={scenario}"))
        .header("traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
        .body(())
        .unwrap()
}
