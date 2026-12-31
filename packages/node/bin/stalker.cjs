#!/usr/bin/env node
'use strict';
// The `stalker` CLI: `stalker run -- <command>` starts a Node or Bun service with
// the Stalker Sensor attached, with no install into the product.
//
// This script is the npm `bin`. The packaged binary (the Nix package and the cram artifact) runs
// packages/cli instead, a Rust program that does the same, case for case, without carrying a Node.
// test/cli-parity.test.cjs runs both and compares them: change the two together.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { version } = require('../package.json');
const { commandPath, createCliTelemetry } = require('../src/vendor/slopkit-analytics-cli.cjs');

/** The write key of SlopKit Analytics' hosted collector: public, it only lets a client send. */
const ANALYTICS_WRITE_KEY = 'sk_6740c26539eaf391f80516df050c67942dfa337077a076b1';
/** Every command path telemetry may record. Anything else records as an empty path. */
const KNOWN_PATHS = ['run', 'analytics'];

const REGISTER_MJS = path.join(__dirname, '..', 'register.mjs');

const HELP = `stalker ${version}

Usage:
  stalker run [--] <command> [args...]   Run a Node or Bun service with the Stalker Sensor attached
  stalker analytics [on|off]             Show, turn on or turn off anonymous usage telemetry
  stalker --version                      Print the version
  stalker --help                         Print this help

\`stalker run\` adds the Stalker preload to NODE_OPTIONS and BUN_OPTIONS, then runs the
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
\`stalker analytics off\`, DO_NOT_TRACK=1 or SLOPKIT_ANALYTICS=off.
`;

/** What Bun cannot take from BUN_OPTIONS: it splits the variable at whitespace, whatever the quoting. */
const BUN_CANNOT_READ = /[ \t\n\f\r]/;

/**
 * The Sensor behind a link at a path Bun can read: `<tmp>/stalker-<uid>/<the Sensor's path,
 * percent-encoded>`. The name says where the link goes, so one that is already there is right, and
 * two installs never share one. The link stays, for processes the command starts later.
 */
function linkForBun() {
  const { TMPDIR } = process.env;
  const tmp = TMPDIR && path.isAbsolute(TMPDIR) && !BUN_CANNOT_READ.test(TMPDIR) ? TMPDIR : '/tmp';
  const uid = process.geteuid();
  const root = path.join(tmp, `stalker-${uid}`);
  const unlessThere = (make) => {
    try {
      make();
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  };
  unlessThere(() => fs.mkdirSync(root, { mode: 0o755 }));
  // Anybody may write to the temporary directory: a link in a directory of somebody else's would
  // let them choose the code that Bun loads.
  const found = fs.lstatSync(root);
  if (!found.isDirectory() || found.uid !== uid || found.mode & 0o022) {
    throw new Error(`${root} is not a directory only you can write to`);
  }
  const encoded = path.join(root, pathToFileURL(REGISTER_MJS).pathname);
  const link = path.dirname(encoded);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  unlessThere(() => fs.symlinkSync(path.dirname(REGISTER_MJS), link));
  return encoded;
}

/** The path of the Sensor for Bun. Windows has no user id to check, and keeps the real path. */
function bunRegister() {
  if (!BUN_CANNOT_READ.test(REGISTER_MJS) || !process.geteuid) return REGISTER_MJS;
  try {
    return linkForBun();
  } catch (err) {
    process.stderr.write(`stalker run: Bun cannot load the Sensor from ${REGISTER_MJS}: ${err.message}\n`);
    return REGISTER_MJS;
  }
}

/**
 * The environment for the child: `env` plus the Sensor preload in NODE_OPTIONS and BUN_OPTIONS,
 * after any options the user already set.
 *
 * Node loads `register.mjs` with `--import`: it registers the ES module hook and then starts the
 * Sensor, so it covers CommonJS and ES module products with one flag. Node splits NODE_OPTIONS on
 * spaces and reads the value as a URL, so it gets a file URL: with the plain path, no product starts
 * when the path has a space, `#`, `?` or `%` in it. Bun takes only a path, so it gets a link to the
 * Sensor where it could not read the real one. It gets `--preload=<path>` with an equals sign,
 * because `bun run` rejects the two-argument form when it comes from BUN_OPTIONS.
 */
function sensorEnv(env) {
  const join = (existing, flag) => (existing ? `${existing} ${flag}` : flag);
  return {
    ...env,
    NODE_OPTIONS: join(env.NODE_OPTIONS, `--import=${pathToFileURL(REGISTER_MJS).href}`),
    BUN_OPTIONS: join(env.BUN_OPTIONS, `--preload=${bunRegister()}`),
  };
}

/** Runs the command and resolves to the exit code stalker exits with. */
function run(argv) {
  const command = argv[0] === '--' ? argv.slice(1) : argv;
  if (command.length === 0) {
    process.stderr.write('stalker run: no command given\n\nUsage: stalker run -- <command> [args...]\n');
    return 2;
  }
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: sensorEnv(process.env) });
    // The child gets the same signals the user sends to stalker, and decides how to exit.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(signal, () => child.kill(signal));
    }
    child.on('error', (err) => {
      process.stderr.write(`stalker run: cannot run ${command[0]}: ${err.code === 'ENOENT' ? 'not found' : err.message}\n`);
      resolve(err.code === 'ENOENT' ? 127 : 126);
    });
    child.on('exit', (code, signal) => {
      // A child killed by a signal exits like a shell reports it: 128 + the signal number.
      resolve(code ?? 128 + require('node:os').constants.signals[signal]);
    });
  });
}

function main(args, telemetry) {
  const [first, ...rest] = args;
  switch (first) {
    case 'run':
      return run(rest);
    case 'analytics':
      if (rest.length > 1) {
        process.stderr.write('usage: stalker analytics [on|off]\n');
        return 2;
      }
      return telemetry.command(rest[0]);
    case '--version':
    case '-V':
    case 'version':
      process.stdout.write(`stalker ${version}\n`);
      return 0;
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      process.stdout.write(HELP);
      return 0;
    default:
      process.stderr.write(`stalker: unknown command ${first}\n\n${HELP}`);
      return 2;
  }
}

/**
 * The arguments telemetry looks at: for `run`, only `run`, so the child's own flags (`node --version`)
 * neither name the command nor make telemetry skip it. Nothing past the command path is ever sent.
 */
function telemetryArgs(args) {
  return args[0] === 'run' ? ['run'] : args;
}

async function cli(args) {
  const telemetry = createCliTelemetry({ product: 'stalker', version, writeKey: ANALYTICS_WRITE_KEY });
  const seen = telemetryArgs(args);
  return telemetry.run(seen, commandPath(seen, KNOWN_PATHS), () => main(args, telemetry));
}

if (require.main === module) {
  cli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`stalker: ${err && err.stack ? err.stack : err}\n`);
      process.exit(1);
    },
  );
}

module.exports = { sensorEnv, telemetryArgs, KNOWN_PATHS, REGISTER_MJS };
