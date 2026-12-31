//! The `stalker` CLI of the packaged binary (the Nix package and the cram artifact).
//!
//! It does what `packages/node/bin/stalker.cjs` does, case for case: that script stays the
//! npm `bin`, and `packages/node/test/cli-parity.test.cjs` runs both and compares them.
//! Change the two together.
//!
//! A static binary, so the artifact carries no Node: the Sensor runs in the product's own
//! `node` or `bun`, and this process only sets NODE_OPTIONS and BUN_OPTIONS, starts the
//! command and passes signals and the exit code through.

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::atomic::{AtomicI32, Ordering};

use slopkit_analytics::cli::{command_path, CliTelemetry};

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The write key of SlopKit Analytics' hosted collector: public, it only lets a client send.
const ANALYTICS_WRITE_KEY: &str = "sk_6740c26539eaf391f80516df050c67942dfa337077a076b1";
/// Every command path telemetry may record. Anything else records as an empty path.
const KNOWN_PATHS: &[&str] = &["run", "analytics"];

/// The help text after its `stalker <version>` line.
const USAGE: &str = "
Usage:
  stalker run [--] <command> [args...]   Run a Node or Bun service with the Stalker Sensor attached
  stalker analytics [on|off]             Show, turn on or turn off anonymous usage telemetry
  stalker --version                      Print the version
  stalker --help                         Print this help

`stalker run` adds the Stalker preload to NODE_OPTIONS and BUN_OPTIONS, then runs the
command with every other environment variable unchanged (STALKER_* included), so
the preload reaches any node or bun process the command starts. The product needs
no change and no install. The command's exit code is stalker's.

Examples:
  stalker run -- node server.cjs
  STALKER_COVERAGE=1 stalker run -- bun run server.ts
  stalker run -- npm start

Settings are the STALKER_* environment variables; see https://stalker.slopkit.dev/docs/.

The CLI (not the Sensor) sends anonymous usage telemetry: the command name, exit code,
duration, version, OS and architecture, never arguments. Turn it off with
`stalker analytics off`, DO_NOT_TRACK=1 or SLOPKIT_ANALYTICS=off.
";

/// The running command's pid, for the signal handler. 0 while there is none.
static CHILD: AtomicI32 = AtomicI32::new(0);

extern "C" fn forward(signal: libc::c_int) {
    let pid = CHILD.load(Ordering::SeqCst);
    if pid > 0 {
        // SAFETY: kill is async-signal-safe.
        unsafe { libc::kill(pid, signal) };
    }
}

/// A closed pipe (`stalker --help | head -1`) must not turn into a panic.
fn out(text: &str) {
    let _ = std::io::stdout().write_all(text.as_bytes());
}

fn err(text: &str) {
    let _ = std::io::stderr().write_all(text.as_bytes());
}

/// The Sensor's `<prefix>/lib/node_modules/@slopkit/stalker/register.mjs`, for this binary at
/// `<prefix>/bin/stalker`. Found from the running executable with symlinks resolved, so it is
/// right wherever the package really is: `/nix/store`, or cram's own store when the artifact
/// runs the binary in place.
fn register_mjs() -> std::io::Result<PathBuf> {
    let exe = std::env::current_exe()?.canonicalize()?;
    let prefix = exe.parent().and_then(|bin| bin.parent()).unwrap_or(&exe);
    Ok(prefix.join("lib/node_modules/@slopkit/stalker/register.mjs"))
}

/// True for a path Bun cannot take from BUN_OPTIONS: it splits the variable at whitespace, whatever
/// the quoting.
fn bun_cannot_read(path: &Path) -> bool {
    let bytes = path.as_os_str().as_encoded_bytes();
    bytes.iter().any(u8::is_ascii_whitespace)
}

/// The Sensor behind a link at a path Bun can read: `<tmp>/stalker-<uid>/<the Sensor's path,
/// percent-encoded>`. The name says where the link goes, so one that is already there is right, and
/// two installs never share one. The link stays, for processes the command starts later.
fn link_for_bun(register: &Path, register_url: &url::Url) -> std::io::Result<PathBuf> {
    let tmp = std::env::var_os("TMPDIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && !bun_cannot_read(dir))
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    // SAFETY: geteuid cannot fail and touches no memory.
    let uid = unsafe { libc::geteuid() };
    let root = tmp.join(format!("stalker-{uid}"));
    let existing = |result: std::io::Result<()>| match result {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    };
    existing(std::fs::DirBuilder::new().mode(0o755).create(&root))?;
    // Anybody may write to the temporary directory: a link in a directory of somebody else's would
    // let them choose the code that Bun loads.
    let found = std::fs::symlink_metadata(&root)?;
    if !found.is_dir() || found.uid() != uid || found.mode() & 0o022 != 0 {
        return Err(std::io::Error::other(format!(
            "{} is not a directory only you can write to",
            root.display()
        )));
    }
    let encoded = root.join(register_url.path().trim_start_matches('/'));
    let (Some(link), Some(sensor)) = (encoded.parent(), register.parent()) else {
        return Err(std::io::Error::other("the Sensor has no directory"));
    };
    if let Some(parent) = link.parent() {
        std::fs::create_dir_all(parent)?;
    }
    existing(symlink(sensor, link))?;
    Ok(encoded)
}

/// `flag` after any options the user already set.
fn join(existing: Option<OsString>, flag: OsString) -> OsString {
    match existing {
        Some(mut value) if !value.is_empty() => {
            value.push(" ");
            value.push(flag);
            value
        }
        _ => flag,
    }
}

/// Runs the command and returns the exit code stalker exits with.
///
/// The child gets the environment as it is, plus the Sensor preload in NODE_OPTIONS and
/// BUN_OPTIONS. Node loads `register.mjs` with `--import`: it registers the ES module hook and
/// then starts the Sensor, so it covers CommonJS and ES module products with one flag. Node splits
/// NODE_OPTIONS on spaces and reads the value as a URL, so it gets a file URL: with the plain path,
/// no product starts when the path has a space, `#`, `?` or `%` in it. Bun takes only a path, so it
/// gets a link to the Sensor where it could not read the real one. It gets `--preload=<path>` with
/// an equals sign, because `bun run` rejects the two-argument form when it comes from BUN_OPTIONS.
/// Arguments and variables are passed on as bytes, not as text.
fn run(argv: &[OsString]) -> i32 {
    let command = if argv.first().is_some_and(|arg| arg == "--") {
        &argv[1..]
    } else {
        argv
    };
    let Some((program, rest)) = command.split_first() else {
        err("stalker run: no command given\n\nUsage: stalker run -- <command> [args...]\n");
        return 2;
    };
    let register = match register_mjs() {
        Ok(path) => path,
        Err(error) => {
            err(&format!("stalker run: cannot find the Sensor: {error}\n"));
            return 1;
        }
    };
    let Ok(register_url) = url::Url::from_file_path(&register) else {
        err("stalker run: cannot find the Sensor: its path is not absolute\n");
        return 1;
    };
    let bun_register = if bun_cannot_read(&register) {
        link_for_bun(&register, &register_url).unwrap_or_else(|error| {
            err(&format!(
                "stalker run: Bun cannot load the Sensor from {}: {error}\n",
                register.display()
            ));
            register.clone()
        })
    } else {
        register
    };
    let mut preload = OsString::from("--preload=");
    preload.push(bun_register);
    let mut child = match Command::new(program)
        .args(rest)
        .env(
            "NODE_OPTIONS",
            join(
                std::env::var_os("NODE_OPTIONS"),
                format!("--import={register_url}").into(),
            ),
        )
        .env(
            "BUN_OPTIONS",
            join(std::env::var_os("BUN_OPTIONS"), preload),
        )
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let missing = error.kind() == std::io::ErrorKind::NotFound;
            let reason = if missing {
                "not found".to_string()
            } else {
                error.to_string()
            };
            err(&format!(
                "stalker run: cannot run {}: {reason}\n",
                program.to_string_lossy()
            ));
            return if missing { 127 } else { 126 };
        }
    };
    // The child gets the same signals the user sends to stalker, and decides how to exit.
    CHILD.store(child.id() as i32, Ordering::SeqCst);
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        // SAFETY: `forward` only reads an atomic and calls kill.
        unsafe {
            libc::signal(
                signal,
                forward as extern "C" fn(libc::c_int) as libc::sighandler_t,
            )
        };
    }
    let status = child.wait();
    CHILD.store(0, Ordering::SeqCst);
    match status {
        // A child killed by a signal exits like a shell reports it: 128 + the signal number.
        Ok(status) => status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
        Err(error) => {
            err(&format!("stalker run: {error}\n"));
            1
        }
    }
}

fn dispatch(args: &[OsString], telemetry: &CliTelemetry) -> i32 {
    let first = args.first().map(|arg| arg.to_string_lossy());
    match first.as_deref() {
        Some("run") => run(&args[1..]),
        Some("analytics") => {
            if args.len() > 2 {
                err("usage: stalker analytics [on|off]\n");
                return 2;
            }
            telemetry.command(
                args.get(1)
                    .map(|action| action.to_string_lossy())
                    .as_deref(),
            )
        }
        Some("--version" | "-V" | "version") => {
            out(&format!("stalker {VERSION}\n"));
            0
        }
        None | Some("--help" | "-h" | "help") => {
            out(&format!("stalker {VERSION}\n{USAGE}"));
            0
        }
        Some(other) => {
            err(&format!(
                "stalker: unknown command {other}\n\nstalker {VERSION}\n{USAGE}"
            ));
            2
        }
    }
}

/// The arguments telemetry looks at: for `run`, only `run`, so the child's own flags
/// (`node --version`) neither name the command nor make telemetry skip it. Nothing past the
/// command path is ever sent.
fn telemetry_args(args: &[OsString]) -> Vec<String> {
    if args.first().map(OsString::as_os_str) == Some(OsStr::new("run")) {
        return vec!["run".to_string()];
    }
    args.iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect()
}

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let telemetry = CliTelemetry::new("stalker", VERSION, ANALYTICS_WRITE_KEY);
    let seen = telemetry_args(&args);
    let code = telemetry.run(&seen, &command_path(&seen, KNOWN_PATHS), || {
        dispatch(&args, &telemetry)
    });
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}
