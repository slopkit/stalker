//! The LLVM profile runtime linked in by `-C instrument-coverage`.
//!
//! Counters are process-global and not atomic: what runs at the same time cannot be told apart.

#[cfg(stalker_instrumented)]
mod rt {
    use std::os::raw::{c_char, c_int};

    extern "C" {
        fn __llvm_profile_reset_counters();
        fn __llvm_profile_get_size_for_buffer() -> u64;
        fn __llvm_profile_write_buffer(buffer: *mut c_char) -> c_int;
        fn __llvm_profile_set_filename(name: *const c_char);
        fn atexit(run: extern "C" fn()) -> c_int;
    }

    pub const INSTRUMENTED: bool = true;

    pub fn reset() {
        // SAFETY: the runtime function takes no arguments and only zeroes counters.
        unsafe { __llvm_profile_reset_counters() }
    }

    /// The counters as a raw profile (`.profraw`), or `None` if the runtime refuses.
    pub fn dump() -> Option<Vec<u8>> {
        // SAFETY: the buffer is sized by the runtime itself, and the runtime writes exactly that size.
        unsafe {
            let size = __llvm_profile_get_size_for_buffer() as usize;
            let mut buf = vec![0u8; size];
            if __llvm_profile_write_buffer(buf.as_mut_ptr() as *mut c_char) != 0 {
                return None;
            }
            Some(buf)
        }
    }

    /// Stops the runtime writing `default.profraw` into the working directory at exit.
    pub fn redirect_exit_dump(path: &std::ffi::CStr) {
        // SAFETY: the runtime copies the string.
        unsafe { __llvm_profile_set_filename(path.as_ptr()) }
    }

    /// Calls `run` when `main` returns or the process calls `exit`.
    pub fn at_exit(run: extern "C" fn()) {
        // SAFETY: `run` is a plain function that lives as long as the process.
        if unsafe { atexit(run) } != 0 {
            eprintln!("stalker-rust: cannot deliver Function Coverage at exit; call Coverage::flush() before");
        }
    }
}

#[cfg(not(stalker_instrumented))]
mod rt {
    pub const INSTRUMENTED: bool = false;
    pub fn reset() {}
    pub fn dump() -> Option<Vec<u8>> {
        None
    }
    pub fn redirect_exit_dump(_: &std::ffi::CStr) {}
    pub fn at_exit(_: extern "C" fn()) {}
}

pub use rt::*;
