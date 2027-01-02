//! A tiny HTTP/1.1 client: rat is on loopback and speaks plain JSON, so no TLS and no
//! client library is pulled into the service.

use crate::config::Config;
use crate::convert::FunctionRecord;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// rat refuses bodies over 32 KiB on `/v1/coverage`.
const MAX_BODY: usize = 30_000;
const MAX_FUNCTIONS_PER_RECORD: usize = 120;
/// What the functions of one record may take of a body. Names of generic functions are long.
const MAX_FUNCTIONS_SIZE: usize = 25_000;

pub struct Delivery<'a> {
    pub service: &'a str,
    pub trace_id: Option<&'a str>,
    pub request_key: &'a str,
    pub scenario: Option<&'a str>,
    pub step: Option<&'a str>,
    pub exact: bool,
    pub time_unix_ms: u128,
    pub message_prefix: &'a str,
}

/// A function as rat reads it, and its size.
fn function(f: &FunctionRecord) -> (serde_json::Value, usize) {
    let json = serde_json::json!({
        "name": f.name.chars().take(400).collect::<String>(),
        "line": f.line, "column": f.column,
        "endLine": f.end_line, "endColumn": f.end_column,
        "count": f.count,
    });
    let size = json.to_string().len();
    (json, size)
}

/// Builds rat `/v1/coverage` bodies: one record per file, each under the body limit.
pub fn bodies(d: &Delivery, functions: &[FunctionRecord]) -> Vec<String> {
    let mut records: Vec<(String, usize)> = Vec::new(); // (json, bytes)
    let mut i = 0;
    while i < functions.len() {
        let file = &functions[i].file;
        let mut j = i;
        while j < functions.len() && functions[j].file == *file {
            j += 1;
        }
        let mut rest = functions[i..j].iter().map(function).peekable();
        while rest.peek().is_some() {
            let (mut fns, mut size) = (Vec::new(), 0);
            while let Some((f, n)) = rest.next_if(|(_, n)| fns.len() < MAX_FUNCTIONS_PER_RECORD && size + n <= MAX_FUNCTIONS_SIZE) {
                size += n + 1;
                fns.push(f);
            }
            let rec = serde_json::json!({
                "messageId": format!("{}-{}", d.message_prefix, records.len()),
                "time": d.time_unix_ms as u64,
                "service": d.service,
                "traceId": d.trace_id,
                "requestKey": d.request_key,
                "scenario": d.scenario,
                "step": d.step,
                "file": file,
                "granularity": "function",
                "exact": d.exact,
                "language": "rust",
                "functions": fns,
            })
            .to_string();
            let n = rec.len();
            records.push((rec, n));
        }
        i = j;
    }
    let mut out = Vec::new();
    let (mut cur, mut size) = (Vec::<String>::new(), 0usize);
    for (rec, n) in records {
        if !cur.is_empty() && size + n > MAX_BODY {
            out.push(format!("{{\"coverage\":[{}]}}", cur.join(",")));
            cur.clear();
            size = 0;
        }
        size += n + 1;
        cur.push(rec);
    }
    if !cur.is_empty() {
        out.push(format!("{{\"coverage\":[{}]}}", cur.join(",")));
    }
    out
}

/// Why rat does not have a body.
pub enum Unsent {
    /// It answered, but not with success.
    Refused(String),
    /// It could not be asked, or did not answer in time.
    Away(String),
}

impl std::fmt::Display for Unsent {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Unsent::Refused(why) | Unsent::Away(why) => f.write_str(why),
        }
    }
}

pub fn post(cfg: &Config, path: &str, body: &str, patience: Duration) -> Result<(), Unsent> {
    let answer = ask(cfg, path, body, patience).map_err(Unsent::Away)?;
    match answer.split_whitespace().nth(1) {
        Some("200") => Ok(()),
        _ => Err(Unsent::Refused(format!("rat answered {}", answer.lines().next().unwrap_or("")))),
    }
}

fn ask(cfg: &Config, path: &str, body: &str, patience: Duration) -> Result<String, String> {
    let rest = cfg.endpoint.strip_prefix("http://").ok_or("STALKER_ENDPOINT must start with http://")?;
    let (hostport, base) = rest.split_once('/').map_or((rest, ""), |(h, p)| (h, p));
    let addr = if hostport.contains(':') { hostport.to_string() } else { format!("{hostport}:80") };
    let mut s = TcpStream::connect(&addr).map_err(|e| format!("connect {addr}: {e}"))?;
    s.set_read_timeout(Some(patience)).ok();
    s.set_write_timeout(Some(Duration::from_secs(10))).ok();
    let mut auth = String::new();
    if let Some(key) = &cfg.write_key {
        auth = format!("Authorization: Basic {}\r\n", base64(format!("{key}:").as_bytes()));
    }
    let base = base.trim_end_matches('/');
    let req = format!(
        "POST {}{path} HTTP/1.1\r\nHost: {hostport}\r\nContent-Type: application/json\r\n{auth}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        if base.is_empty() { String::new() } else { format!("/{base}") },
        body.len()
    );
    s.write_all(req.as_bytes()).map_err(|e| format!("write: {e}"))?;
    let mut resp = String::new();
    s.read_to_string(&mut resp).map_err(|e| format!("rat did not answer: {e}"))?;
    Ok(resp)
}

fn base64(input: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in input.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(file: &str, name: &str) -> FunctionRecord {
        FunctionRecord { file: file.into(), name: name.into(), line: 1, column: 1, end_line: 2, end_column: 2, count: 1 }
    }

    #[test]
    fn base64_matches_known_values() {
        assert_eq!(base64(b"key:"), "a2V5Og==");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(base64(b"abc"), "YWJj");
    }

    #[test]
    fn long_names_do_not_make_a_record_that_rat_refuses() {
        let d = Delivery { service: "api", trace_id: None, request_key: "hunt.scenario=a", scenario: Some("a"), step: None, exact: false, time_unix_ms: 1, message_prefix: "m" };
        let fns: Vec<_> = (0..300).map(|i| f("/src/a.rs", &format!("{i}{}", "<service::Generic as \"Trait\">".repeat(20)))).collect();
        let bodies = bodies(&d, &fns);
        assert!(bodies.iter().all(|b| b.len() <= 32_768), "{:?}", bodies.iter().map(String::len).collect::<Vec<_>>());
        let sent: usize = bodies.iter().map(|b| b.matches("endLine").count()).sum();
        assert_eq!(sent, 300);
    }

    #[test]
    fn splits_bodies_under_the_limit_and_by_file() {
        let d = Delivery { service: "api", trace_id: Some("t"), request_key: "hunt.scenario=a", scenario: Some("a"), step: None, exact: true, time_unix_ms: 1, message_prefix: "m" };
        let fns: Vec<_> = (0..2000).map(|i| f(&format!("/src/f{}.rs", i % 4), &format!("function_with_a_long_name_{i}"))).collect();
        let mut sorted = fns.clone();
        sorted.sort_by(|a, b| a.file.cmp(&b.file));
        let bodies = bodies(&d, &sorted);
        assert!(bodies.len() > 1);
        let mut total = 0;
        for b in &bodies {
            assert!(b.len() <= 32_768, "{}", b.len());
            let v: serde_json::Value = serde_json::from_str(b).unwrap();
            for rec in v["coverage"].as_array().unwrap() {
                total += rec["functions"].as_array().unwrap().len();
                assert_eq!(rec["language"], "rust");
            }
        }
        assert_eq!(total, 2000);
    }
}
