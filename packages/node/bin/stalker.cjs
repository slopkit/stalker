#!/usr/bin/env node
'use strict';
// The `stalker` CLI: `stalker run -- <command>` starts a Node or Bun service with
// the Stalker Sensor attached, with no install into the product.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { version } = require('../package.json');

const REGISTER_MJS = path.join(__dirname, '..', 'register.mjs');

const HELP = `stalker ${version}

Usage:
  stalker run [--] <command> [args...]   Run a Node or Bun service with the Stalker Sensor attached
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
`;

/**
 * The environment for the child: `env` plus the Sensor preload in NODE_OPTIONS and BUN_OPTIONS,
 * after any options the user already set.
 *
 * A packaged `stalker` (the Nix package and the cram binary) bundles its own Node to run this script
 * and names that Node's directory in STALKER_OWN_NODE_DIR. cram puts it at the front of PATH, so it
 * is taken out here: the product must get the `node` the user has, not ours. The variable is
 * internal and is not passed on.
 *
 * Node loads `register.mjs` with `--import`: it registers the ES module hook and then starts the
 * Sensor, so it covers CommonJS and ES module products with one flag. Bun gets `--preload=<path>`
 * with an equals sign, because `bun run` rejects the two-argument form when it comes from
 * BUN_OPTIONS.
 */
function sensorEnv(env) {
  const join = (existing, flag) => (existing ? `${existing} ${flag}` : flag);
  const { STALKER_OWN_NODE_DIR: ownNodeDir, ...rest } = env;
  const PATH = ownNodeDir && env.PATH ? env.PATH.split(path.delimiter).filter((dir) => dir !== ownNodeDir).join(path.delimiter) : env.PATH;
  return {
    ...rest,
    ...(PATH === undefined ? {} : { PATH }),
    NODE_OPTIONS: join(env.NODE_OPTIONS, `--import=${REGISTER_MJS}`),
    BUN_OPTIONS: join(env.BUN_OPTIONS, `--preload=${REGISTER_MJS}`),
  };
}

function run(argv) {
  const command = argv[0] === '--' ? argv.slice(1) : argv;
  if (command.length === 0) {
    process.stderr.write('stalker run: no command given\n\nUsage: stalker run -- <command> [args...]\n');
    return 2;
  }
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: sensorEnv(process.env) });
  // The child gets the same signals the user sends to stalker, and decides how to exit.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('error', (err) => {
    process.stderr.write(`stalker run: cannot run ${command[0]}: ${err.code === 'ENOENT' ? 'not found' : err.message}\n`);
    process.exit(err.code === 'ENOENT' ? 127 : 126);
  });
  child.on('exit', (code, signal) => {
    // A child killed by a signal exits like a shell reports it: 128 + the signal number.
    process.exit(code ?? 128 + require('node:os').constants.signals[signal]);
  });
  return null;
}

function main(args) {
  const [first, ...rest] = args;
  switch (first) {
    case 'run':
      return run(rest);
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

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}

module.exports = { sensorEnv, REGISTER_MJS };
