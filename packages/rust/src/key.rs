use http::HeaderMap;

/// What a request's Function Coverage is filed under: the configured baggage entries,
/// plus the trace id from `traceparent`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestKey {
    /// `(name, value)` in the configured key order, only for entries present in the baggage.
    pub entries: Vec<(String, String)>,
    pub trace_id: Option<String>,
}

/// The baggage entry `stalker.flush=1` asks to deliver everything that ran before the request.
pub(crate) fn asks_for_flush(headers: &HeaderMap) -> bool {
    baggage(headers).iter().any(|(k, v)| k == "stalker.flush" && v == "1")
}

fn baggage(headers: &HeaderMap) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    for value in headers.get_all("baggage") {
        let Ok(text) = value.to_str() else { continue };
        for member in text.split(',') {
            // Drop properties (`;prop`), then split on the first `=`.
            let member = member.split(';').next().unwrap_or("").trim();
            if let Some((k, v)) = member.split_once('=') {
                found.push((k.trim().to_string(), percent_decode(v.trim())));
            }
        }
    }
    found
}

impl RequestKey {
    pub fn new(entries: Vec<(String, String)>, trace_id: Option<String>) -> Self {
        RequestKey { entries, trace_id }
    }

    /// `None` when the request carries none of the configured baggage entries.
    pub fn from_headers(headers: &HeaderMap, keys: &[String]) -> Option<RequestKey> {
        let found = baggage(headers);
        let entries: Vec<(String, String)> = keys
            .iter()
            .filter_map(|k| found.iter().find(|(name, _)| name == k).cloned())
            .collect();
        if entries.is_empty() {
            return None;
        }
        let trace_id = headers
            .get("traceparent")
            .and_then(|v| v.to_str().ok())
            .and_then(|t| t.split('-').nth(1))
            .filter(|id| id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit()))
            .map(str::to_string);
        Some(RequestKey { entries, trace_id })
    }

    /// `hunt.scenario=signup,hunt.step=1`, the same text the Node Sensor sends.
    pub fn text(&self) -> String {
        self.entries.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(",")
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.entries.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(http::header::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap());
        }
        h
    }

    #[test]
    fn parses_baggage_and_trace_id() {
        let h = headers(&[
            ("baggage", "other=1, hunt.step=3;prop=x, hunt.scenario=sign%20up"),
            ("traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"),
        ]);
        let keys = vec!["hunt.scenario".to_string(), "hunt.step".to_string()];
        let k = RequestKey::from_headers(&h, &keys).unwrap();
        assert_eq!(k.text(), "hunt.scenario=sign up,hunt.step=3");
        assert_eq!(k.trace_id.as_deref(), Some("0af7651916cd43dd8448eb211c80319c"));
        assert_eq!(k.get("hunt.step"), Some("3"));
    }

    #[test]
    fn no_key_entries_means_no_key() {
        let keys = vec!["hunt.scenario".to_string()];
        assert!(RequestKey::from_headers(&headers(&[("baggage", "a=b")]), &keys).is_none());
        assert!(RequestKey::from_headers(&headers(&[]), &keys).is_none());
    }

    #[test]
    fn a_flush_is_asked_for_in_the_baggage() {
        assert!(asks_for_flush(&headers(&[("baggage", "hunt.scenario=a, stalker.flush=1")])));
        assert!(!asks_for_flush(&headers(&[("baggage", "stalker.flush=0")])));
        assert!(!asks_for_flush(&headers(&[])));
    }

    #[test]
    fn percent_decode_edges() {
        assert_eq!(percent_decode("a%2Cb"), "a,b");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("%zz"), "%zz");
    }
}
