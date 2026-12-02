// Records whether the crate is being built with `-C instrument-coverage`. Without
// it the LLVM profile runtime is not linked, so the layer must stay a no-op.
fn main() {
    println!("cargo::rustc-check-cfg=cfg(stalker_instrumented)");
    println!("cargo::rerun-if-env-changed=CARGO_ENCODED_RUSTFLAGS");
    let flags = std::env::var("CARGO_ENCODED_RUSTFLAGS").unwrap_or_default();
    if flags.contains("instrument-coverage") || flags.contains("profile-generate") {
        println!("cargo::rustc-cfg=stalker_instrumented");
    }
}
