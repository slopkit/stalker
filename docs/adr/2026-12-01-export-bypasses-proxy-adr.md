# ADR: Stalker's export to rat never goes through the proxy

**Status:** Accepted  
**Date:** 2026-12-01  
**Deciders:** SlopKit maintainers  

## Context

Decoy intercepts a product's outgoing calls by setting `HTTP_PROXY` and `HTTPS_PROXY` on the product process. Node only honours them when `NODE_USE_ENV_PROXY=1` is set; Bun always does. Measured with a recording fake proxy: with those variables set and no `NO_PROXY`, `fetch` goes through the proxy in both Node and Bun, while `node:http` with a fresh `new http.Agent()` goes direct in both.

Telemetry through Decoy would show up in its Call Journal as product traffic, could be blocked by its Unmatched Policy, and would fail for a rat at a hosted `https` URL that Decoy does not know.

## Decision

The exporter uses `node:http` and `node:https` with a dedicated agent per scheme. It never follows `HTTP(S)_PROXY` or `NO_PROXY`. `STALKER_USE_PROXY=1` switches to the global agent, which follows the environment, for products that can only reach rat through a corporate proxy.

## Alternatives considered

- **`fetch` and tell users to add rat to `NO_PROXY`.** Easy to forget, and it fails silently as a missing Signal. **Rejected.**
- **Add rat's host to `NO_PROXY` from inside the preload.** Changes the environment the product's own calls see, and Node reads the proxy settings at startup anyway. **Rejected.**

## Consequences

- Exports are plain connections without keep-alive, one per batch (about one per second). That is negligible against a local or nearby rat.
- Under Bun the OTLP calls are not seen by the `fetch` wrapper either, so Stalker never traces itself.
