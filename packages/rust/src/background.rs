//! `STALKER_COVERAGE_BACKGROUND=1`: Function Coverage that includes Background Work.
//!
//! The counters are never reset here. Each dump is a copy of them, and what ran in a
//! [`Window`](Job::Window) is what differs from the copy before it, so no count can fall between two
//! windows. A window belongs to the Request Keys that were current while it lasted.
//!
//! Requests only copy the counters, and only the request that starts a new key does. One thread of
//! our own turns the copies into functions, in order, and sends them.

use crate::config::Config;
use crate::convert::{self, Counters};
use crate::key::RequestKey;
use crate::send::{self, Unsent};
use crate::{bodies, profile};
use std::collections::VecDeque;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

/// A key that was current this recently joins the current one instead of taking its place: it is a
/// late request of the Scenario before, or two Scenarios take turns. Replacing the current key
/// would take its Background Work away from it.
const LATE: Duration = Duration::from_secs(10);

/// Copies of the counters that may wait for the thread. One is as large as the profile of the
/// binary. With more waiting, a new key shares the window of the current one.
const MAX_WAITING: usize = 4;

/// No request waits for rat, and it can need many seconds to store a full body.
const PATIENCE: Duration = Duration::from_secs(120);

/// Long enough for the first conversion of a big binary, which reads its whole coverage map.
const AT_EXIT: Duration = Duration::from_secs(30);

enum Job {
    Window {
        raw: Vec<u8>,
        owners: Vec<RequestKey>,
    },
    /// Called once all before it is done, with whether all of it was delivered.
    Tell(Box<dyn FnOnce(bool) + Send>),
}

struct State {
    /// The keys that the running window belongs to. Never empty.
    owners: Vec<RequestKey>,
    in_flight: Vec<RequestKey>,
    /// When a request of a key last started or ended.
    seen: Vec<(RequestKey, Instant)>,
    waiting: usize,
    /// When to close the window although no new key came, and how long after that again.
    idle_at: Option<Instant>,
    idle: Duration,
    jobs: Sender<Job>,
}

#[derive(Clone)]
pub(crate) struct Background(Arc<Inner>);

struct Inner {
    cfg: Config,
    state: Mutex<State>,
}

/// Held while a request with a Request Key runs.
pub(crate) struct InFlight {
    background: Background,
    key: RequestKey,
}

/// What ran before the first request with a Request Key.
pub(crate) fn startup() -> RequestKey {
    RequestKey::new(vec![("stalker.window".into(), "startup".into())], None)
}

impl Background {
    pub fn start(cfg: &Config) -> Background {
        let (jobs, todo) = channel();
        let state = State {
            owners: vec![startup()],
            in_flight: Vec::new(),
            seen: Vec::new(),
            waiting: 0,
            idle_at: None,
            idle: cfg.idle,
            jobs,
        };
        let background = Background(Arc::new(Inner { cfg: cfg.clone(), state: Mutex::new(state) }));
        let worker = background.clone();
        let spawned = std::thread::Builder::new().name("stalker-coverage".into()).spawn(move || worker.work(todo));
        if let Err(e) = spawned {
            eprintln!("stalker-rust: cannot start the thread that delivers Function Coverage: {e}");
        }
        deliver_at_exit(&background);
        background
    }

    /// A request with this key starts. Closes the window when the key is a new one.
    pub fn enter(&self, key: RequestKey) -> InFlight {
        // A window holds many traces, so it cannot be filed under one of them.
        let key = RequestKey { trace_id: None, ..key };
        let now = Instant::now();
        let mut s = self.lock();
        if !s.owners.contains(&key) {
            let mut owners = vec![key.clone()];
            add(&mut owners, &s.in_flight);
            if s.seen.iter().any(|(k, at)| *k == key && now.duration_since(*at) < LATE) {
                add(&mut owners, &s.owners);
            }
            if s.waiting < MAX_WAITING {
                self.close(&mut s, owners);
            } else {
                add(&mut s.owners, &owners);
            }
        }
        s.in_flight.push(key.clone());
        self.touch(&mut s, &key, now);
        InFlight { background: self.clone(), key }
    }

    /// Takes what ran so far and waits until rat has it. False when it does not.
    pub async fn flush(&self) -> bool {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.close_and_tell(Box::new(move |all| {
            let _ = tx.send(all);
        }));
        rx.await.unwrap_or(false)
    }

    fn close_and_tell(&self, tell: Box<dyn FnOnce(bool) + Send>) {
        let mut s = self.lock();
        let owners = s.owners.clone();
        self.close(&mut s, owners);
        let _ = s.jobs.send(Job::Tell(tell));
    }

    /// Ends the running window and starts one that belongs to `next`.
    fn close(&self, s: &mut State, next: Vec<RequestKey>) {
        let t = Instant::now();
        let Some(raw) = profile::dump() else {
            eprintln!("stalker-rust: could not read the profile counters");
            return add(&mut s.owners, &next);
        };
        convert::debug(&format!("{} bytes of counters copied in {:?}", raw.len(), t.elapsed()));
        let owners = std::mem::replace(&mut s.owners, next);
        s.waiting += 1;
        let _ = s.jobs.send(Job::Window { raw, owners });
    }

    fn touch(&self, s: &mut State, key: &RequestKey, now: Instant) {
        s.seen.retain(|(k, at)| k != key && now.duration_since(*at) < LATE);
        s.seen.push((key.clone(), now));
        s.idle = self.0.cfg.idle;
        s.idle_at = Some(now + s.idle);
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Closes the window when no keyed request came or went for a while, and says when to look
    /// again. Each time in a row waits twice as long, so a quiet service does not convert for ever.
    fn idle(&self) -> Duration {
        let now = Instant::now();
        let mut s = self.lock();
        match s.idle_at {
            None => s.idle,
            Some(at) if at > now => at - now,
            Some(_) => {
                let owners = s.owners.clone();
                self.close(&mut s, owners);
                s.idle = s.idle.saturating_mul(2).min(Duration::from_secs(24 * 3600));
                s.idle_at = Some(now + s.idle);
                Duration::ZERO
            }
        }
    }

    fn work(&self, todo: Receiver<Job>) {
        let cfg = &self.0.cfg;
        // Now, so the first window does not wait for it.
        if let Some(Err(e)) = profile::dump().map(|raw| convert::read_map(cfg, &raw)) {
            eprintln!("stalker-rust: {e}");
        }
        let mut before = Counters::new();
        // Keys whose window could not be read. `before` stays as it was, so the next one that can
        // be has that window in it, and belongs to them too.
        let mut owed: Vec<RequestKey> = Vec::new();
        let mut post = Post::default();
        let mut asking: Vec<Box<dyn FnOnce(bool) + Send>> = Vec::new();
        loop {
            let quiet = self.idle();
            // Copies first: they are large, and when too many wait, keys have to share a window.
            match todo.recv_timeout(if post.to_send.is_empty() { quiet } else { Duration::ZERO }) {
                Ok(Job::Tell(tell)) => asking.push(tell),
                Ok(Job::Window { raw, owners }) => {
                    self.lock().waiting -= 1;
                    add(&mut owed, &owners);
                    match convert::ran_since(cfg, &before, &raw) {
                        Ok((functions, now)) => {
                            post.to_send.extend(owed.drain(..).flat_map(|key| bodies(cfg, &key, &functions, false)));
                            before = now;
                        }
                        Err(e) => eprintln!("stalker-rust: {e}"),
                    }
                    post.to_send.append(&mut post.failed);
                }
                Err(_) => post.send_one(cfg),
            }
            if post.to_send.is_empty() {
                asking.drain(..).for_each(|tell| tell(owed.is_empty() && post.failed.is_empty()));
            }
        }
    }
}

/// Bodies for rat. What it does not take is tried again after the next window; it knows a record
/// that it has already.
#[derive(Default)]
struct Post {
    to_send: VecDeque<String>,
    failed: VecDeque<String>,
}

impl Post {
    fn send_one(&mut self, cfg: &Config) {
        let Some(body) = self.to_send.pop_front() else { return };
        let Err(e) = send::post(cfg, "/v1/coverage", &body, PATIENCE) else { return };
        eprintln!("stalker-rust: {e}; it is sent again with the next window");
        self.failed.push_back(body);
        if matches!(e, Unsent::Away(_)) {
            self.failed.append(&mut self.to_send);
        }
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut s = self.background.lock();
        if let Some(i) = s.in_flight.iter().position(|k| *k == self.key) {
            s.in_flight.swap_remove(i);
        }
        self.background.touch(&mut s, &self.key, Instant::now());
    }
}

fn add(to: &mut Vec<RequestKey>, more: &[RequestKey]) {
    for key in more {
        if !to.contains(key) {
            to.push(key.clone());
        }
    }
}

static RUNNING: Mutex<Vec<Background>> = Mutex::new(Vec::new());

/// `main` returning and `std::process::exit` deliver what is left. A signal that kills the process does not.
fn deliver_at_exit(background: &Background) {
    static ONCE: Once = Once::new();
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).push(background.clone());
    ONCE.call_once(|| profile::at_exit(at_exit));
}

extern "C" fn at_exit() {
    let running = std::mem::take(&mut *RUNNING.lock().unwrap_or_else(|e| e.into_inner()));
    for background in running {
        let (tx, rx) = channel();
        background.close_and_tell(Box::new(move |all| {
            let _ = tx.send(all);
        }));
        if !rx.recv_timeout(AT_EXIT).unwrap_or(false) {
            eprintln!("stalker-rust: the process ends before all Function Coverage was delivered");
        }
    }
}
