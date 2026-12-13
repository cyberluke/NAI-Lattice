//! Thin hardened C ABI wrapper around `nai_lattice_hotstore_fjall::FjallTxStore`.
//!
//! `unsafe` is strictly confined to the `#[no_mangle] pub extern "C"` boundary functions,
//! with null/alignment/length checks and `catch_unwind` panic guards on every entrypoint.

#![deny(unsafe_op_in_unsafe_fn)]

use std::cell::RefCell;
use std::ffi::CString;
use std::os::raw::c_char;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;

use nai_lattice_hotstore::HotStoreError;
use nai_lattice_hotstore_fjall::{FjallTxHandle, FjallTxOptions, FjallTxStore};

pub const NAI_FJALL_ABI_VERSION: u32 = 1;

pub const NAI_FJALL_OK: i32 = 0;
pub const NAI_FJALL_NOT_FOUND: i32 = 1;
pub const NAI_FJALL_ERR_INVALID_ARG: i32 = -1;
pub const NAI_FJALL_ERR_LOCKED: i32 = -2;
pub const NAI_FJALL_ERR_IO: i32 = -3;
pub const NAI_FJALL_ERR_TX_BUSY: i32 = -4;
pub const NAI_FJALL_ERR_PANIC: i32 = -5;

const MAX_PATH_LEN: usize = 4096;
const MAX_KEY_LEN: usize = 65_536;
const MAX_VAL_LEN: usize = 256 * 1024 * 1024;

/// Opaque database handle owned across FFI.
pub struct FjallDbHandle {
    store: FjallTxStore,
}

/// Opaque transaction handle owned across FFI.
pub struct FjallTxHandleBox {
    tx: FjallTxHandle,
}

thread_local! {
    static LAST_ERROR: RefCell<CString> = RefCell::new(CString::default());
}

fn set_last_error(msg: &str) {
    let sanitized = msg.replace('\0', " ");
    let cstr = CString::new(sanitized).unwrap_or_default();
    LAST_ERROR.with(|cell| {
        *cell.borrow_mut() = cstr;
    });
}

fn clear_last_error() {
    LAST_ERROR.with(|cell| {
        *cell.borrow_mut() = CString::default();
    });
}

fn map_hotstore_err(err: &HotStoreError) -> i32 {
    let msg = format!("{err}");
    set_last_error(&msg);
    match err {
        HotStoreError::Backend(s) if s.starts_with("locked:") => NAI_FJALL_ERR_LOCKED,
        HotStoreError::Backend(s) if s.starts_with("tx_busy:") => NAI_FJALL_ERR_TX_BUSY,
        HotStoreError::Range(_) | HotStoreError::Serialize(_) => NAI_FJALL_ERR_INVALID_ARG,
        _ => NAI_FJALL_ERR_IO,
    }
}

fn alloc_boxed_bytes(vec: Vec<u8>) -> (*mut u8, usize) {
    if vec.is_empty() {
        return (std::ptr::null_mut(), 0);
    }
    let boxed: Box<[u8]> = vec.into_boxed_slice();
    let len = boxed.len();
    let raw: *mut [u8] = Box::into_raw(boxed);
    (raw as *mut u8, len)
}

fn encode_kv_pairs(pairs: Vec<(Vec<u8>, Vec<u8>)>) -> Result<Vec<u8>, i32> {
    let count = u32::try_from(pairs.len()).map_err(|_| {
        set_last_error("prefix_scan result count exceeds u32");
        NAI_FJALL_ERR_IO
    })?;
    let total_payload: usize = pairs
        .iter()
        .map(|(k, v)| 8usize.saturating_add(k.len()).saturating_add(v.len()))
        .sum();
    let mut out = Vec::with_capacity(4usize.saturating_add(total_payload));
    out.extend_from_slice(&count.to_le_bytes());
    for (k, v) in pairs {
        let klen = u32::try_from(k.len()).map_err(|_| {
            set_last_error("key length exceeds u32");
            NAI_FJALL_ERR_IO
        })?;
        let vlen = u32::try_from(v.len()).map_err(|_| {
            set_last_error("value length exceeds u32");
            NAI_FJALL_ERR_IO
        })?;
        out.extend_from_slice(&klen.to_le_bytes());
        out.extend_from_slice(&k);
        out.extend_from_slice(&vlen.to_le_bytes());
        out.extend_from_slice(&v);
    }
    Ok(out)
}

fn run_ffi<F: FnOnce() -> i32>(f: F) -> i32 {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(code) => code,
        Err(_) => {
            set_last_error("rust panic across FFI boundary");
            NAI_FJALL_ERR_PANIC
        }
    }
}

fn validate_path_bytes(bytes: &[u8]) -> Result<PathBuf, i32> {
    if bytes.is_empty() || bytes.len() > MAX_PATH_LEN {
        set_last_error("invalid path length");
        return Err(NAI_FJALL_ERR_INVALID_ARG);
    }
    let s = std::str::from_utf8(bytes).map_err(|_| {
        set_last_error("path is not valid UTF-8");
        NAI_FJALL_ERR_INVALID_ARG
    })?;
    if s.contains('\0') {
        set_last_error("path contains NUL byte");
        return Err(NAI_FJALL_ERR_INVALID_ARG);
    }
    Ok(PathBuf::from(s))
}

#[no_mangle]
pub extern "C" fn nai_fjall_abi_version() -> u32 {
    NAI_FJALL_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn nai_fjall_last_error() -> *const c_char {
    LAST_ERROR.with(|cell| cell.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn nai_fjall_free_buf(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: `ptr` and `len` must originate from `alloc_boxed_bytes` with `len > 0`.
        unsafe {
            let slice_ptr = std::ptr::slice_from_raw_parts_mut(ptr, len);
            drop(Box::from_raw(slice_ptr));
        }
    }));
}

#[no_mangle]
pub extern "C" fn nai_fjall_open(
    path_ptr: *const u8,
    path_len: usize,
    out_db: *mut *mut FjallDbHandle,
) -> i32 {
    run_ffi(|| {
        if path_ptr.is_null()
            || path_len == 0
            || path_len > MAX_PATH_LEN
            || out_db.is_null()
            || !out_db.is_aligned()
        {
            set_last_error("invalid arguments to nai_fjall_open");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `path_ptr` is non-null and `path_len` is bounded by `MAX_PATH_LEN`.
        let path_bytes = unsafe { std::slice::from_raw_parts(path_ptr, path_len) };
        let path = match validate_path_bytes(path_bytes) {
            Ok(p) => p,
            Err(code) => return code,
        };
        match FjallTxStore::open(FjallTxOptions::new(path)) {
            Ok(store) => {
                clear_last_error();
                let raw = Box::into_raw(Box::new(FjallDbHandle { store }));
                // SAFETY: `out_db` was verified non-null and aligned above.
                unsafe { *out_db = raw };
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_close(db: *mut FjallDbHandle) -> i32 {
    run_ffi(|| {
        if db.is_null() {
            clear_last_error();
            return NAI_FJALL_OK;
        }
        if !db.is_aligned() {
            set_last_error("unaligned db handle in nai_fjall_close");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        clear_last_error();
        // SAFETY: `db` was allocated by `Box::into_raw` in `nai_fjall_open`.
        unsafe { drop(Box::from_raw(db)) };
        NAI_FJALL_OK
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_get(
    db: *const FjallDbHandle,
    key_ptr: *const u8,
    key_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    run_ffi(|| {
        if db.is_null()
            || !db.is_aligned()
            || out_ptr.is_null()
            || !out_ptr.is_aligned()
            || out_len.is_null()
            || !out_len.is_aligned()
            || key_len > MAX_KEY_LEN
            || (key_len > 0 && key_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_get");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_ptr` and `out_len` are non-null and aligned.
        unsafe {
            *out_ptr = std::ptr::null_mut();
            *out_len = 0;
        }
        // SAFETY: `db` is valid; `key_ptr` is valid for `key_len` when `key_len > 0`.
        let db_ref = unsafe { &*db };
        let key = if key_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(key_ptr, key_len) }
        };

        match db_ref.store.get(key) {
            Ok(Some(val)) => {
                clear_last_error();
                let (p, l) = alloc_boxed_bytes(val);
                // SAFETY: `out_ptr` and `out_len` are valid.
                unsafe {
                    *out_ptr = p;
                    *out_len = l;
                }
                NAI_FJALL_OK
            }
            Ok(None) => {
                clear_last_error();
                NAI_FJALL_NOT_FOUND
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_prefix_scan(
    db: *const FjallDbHandle,
    prefix_ptr: *const u8,
    prefix_len: usize,
    limit: u32,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    run_ffi(|| {
        if db.is_null()
            || !db.is_aligned()
            || out_ptr.is_null()
            || !out_ptr.is_aligned()
            || out_len.is_null()
            || !out_len.is_aligned()
            || prefix_len > MAX_KEY_LEN
            || (prefix_len > 0 && prefix_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_prefix_scan");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_ptr` and `out_len` are valid.
        unsafe {
            *out_ptr = std::ptr::null_mut();
            *out_len = 0;
        }
        // SAFETY: `db` is valid.
        let db_ref = unsafe { &*db };
        let prefix = if prefix_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(prefix_ptr, prefix_len) }
        };
        let cap = if limit == 0 {
            None
        } else {
            Some(limit as usize)
        };
        match db_ref.store.scan_prefix(prefix, cap) {
            Ok(pairs) => match encode_kv_pairs(pairs) {
                Ok(buf) => {
                    clear_last_error();
                    let (p, l) = alloc_boxed_bytes(buf);
                    // SAFETY: `out_ptr` and `out_len` are valid.
                    unsafe {
                        *out_ptr = p;
                        *out_len = l;
                    }
                    NAI_FJALL_OK
                }
                Err(code) => code,
            },
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_range_scan(
    db: *const FjallDbHandle,
    start_ptr: *const u8,
    start_len: usize,
    end_ptr: *const u8,
    end_len: usize,
    limit: u32,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    run_ffi(|| {
        if db.is_null()
            || !db.is_aligned()
            || out_ptr.is_null()
            || !out_ptr.is_aligned()
            || out_len.is_null()
            || !out_len.is_aligned()
            || start_len > MAX_KEY_LEN
            || end_len > MAX_KEY_LEN
            || (start_len > 0 && start_ptr.is_null())
            || (end_len > 0 && end_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_range_scan");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_ptr` and `out_len` are valid.
        unsafe {
            *out_ptr = std::ptr::null_mut();
            *out_len = 0;
        }
        // SAFETY: `db` is valid.
        let db_ref = unsafe { &*db };
        let start = if start_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(start_ptr, start_len) }
        };
        let end = if end_ptr.is_null() && end_len == 0 {
            None
        } else if end_len == 0 {
            Some(&[][..])
        } else {
            // SAFETY: checked non-null and bounded above.
            Some(unsafe { std::slice::from_raw_parts(end_ptr, end_len) })
        };
        let cap = if limit == 0 {
            usize::MAX
        } else {
            limit as usize
        };
        match db_ref.store.scan_range(start, end, cap) {
            Ok(pairs) => match encode_kv_pairs(pairs) {
                Ok(buf) => {
                    clear_last_error();
                    let (p, l) = alloc_boxed_bytes(buf);
                    // SAFETY: `out_ptr` and `out_len` are valid.
                    unsafe {
                        *out_ptr = p;
                        *out_len = l;
                    }
                    NAI_FJALL_OK
                }
                Err(code) => code,
            },
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_disk_space(db: *const FjallDbHandle, out_bytes: *mut u64) -> i32 {
    run_ffi(|| {
        if db.is_null() || !db.is_aligned() || out_bytes.is_null() || !out_bytes.is_aligned() {
            set_last_error("invalid arguments to nai_fjall_disk_space");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `db` is valid.
        let db_ref = unsafe { &*db };
        match db_ref.store.disk_space() {
            Ok(bytes) => {
                clear_last_error();
                // SAFETY: `out_bytes` is non-null and aligned.
                unsafe { *out_bytes = bytes };
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_compact_all(db: *const FjallDbHandle) -> i32 {
    run_ffi(|| {
        if db.is_null() || !db.is_aligned() {
            set_last_error("invalid db handle in nai_fjall_compact_all");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `db` is valid.
        let db_ref = unsafe { &*db };
        match db_ref.store.compact_all() {
            Ok(()) => {
                clear_last_error();
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_begin(
    db: *const FjallDbHandle,
    out_tx: *mut *mut FjallTxHandleBox,
) -> i32 {
    run_ffi(|| {
        if db.is_null() || !db.is_aligned() || out_tx.is_null() || !out_tx.is_aligned() {
            set_last_error("invalid arguments to nai_fjall_tx_begin");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_tx` is non-null and aligned.
        unsafe { *out_tx = std::ptr::null_mut() };
        // SAFETY: `db` is valid.
        let db_ref = unsafe { &*db };
        match db_ref.store.begin_tx() {
            Ok(tx) => {
                clear_last_error();
                let raw = Box::into_raw(Box::new(FjallTxHandleBox { tx }));
                // SAFETY: `out_tx` is valid.
                unsafe { *out_tx = raw };
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_get(
    tx: *const FjallTxHandleBox,
    key_ptr: *const u8,
    key_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    run_ffi(|| {
        if tx.is_null()
            || !tx.is_aligned()
            || out_ptr.is_null()
            || !out_ptr.is_aligned()
            || out_len.is_null()
            || !out_len.is_aligned()
            || key_len > MAX_KEY_LEN
            || (key_len > 0 && key_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_tx_get");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_ptr` and `out_len` are valid.
        unsafe {
            *out_ptr = std::ptr::null_mut();
            *out_len = 0;
        }
        // SAFETY: `tx` is valid.
        let tx_ref = unsafe { &*tx };
        let key = if key_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(key_ptr, key_len) }
        };
        match tx_ref.tx.get(key) {
            Ok(Some(val)) => {
                clear_last_error();
                let (p, l) = alloc_boxed_bytes(val);
                // SAFETY: `out_ptr` and `out_len` are valid.
                unsafe {
                    *out_ptr = p;
                    *out_len = l;
                }
                NAI_FJALL_OK
            }
            Ok(None) => {
                clear_last_error();
                NAI_FJALL_NOT_FOUND
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_put(
    tx: *mut FjallTxHandleBox,
    key_ptr: *const u8,
    key_len: usize,
    val_ptr: *const u8,
    val_len: usize,
) -> i32 {
    run_ffi(|| {
        if tx.is_null()
            || !tx.is_aligned()
            || key_len > MAX_KEY_LEN
            || val_len > MAX_VAL_LEN
            || (key_len > 0 && key_ptr.is_null())
            || (val_len > 0 && val_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_tx_put");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `tx` is valid and exclusively held via single-writer handle semantics.
        let tx_ref = unsafe { &mut *tx };
        let key = if key_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(key_ptr, key_len) }
        };
        let val = if val_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(val_ptr, val_len) }
        };
        tx_ref.tx.put(key, val);
        clear_last_error();
        NAI_FJALL_OK
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_delete(
    tx: *mut FjallTxHandleBox,
    key_ptr: *const u8,
    key_len: usize,
) -> i32 {
    run_ffi(|| {
        if tx.is_null()
            || !tx.is_aligned()
            || key_len > MAX_KEY_LEN
            || (key_len > 0 && key_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_tx_delete");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `tx` is valid.
        let tx_ref = unsafe { &mut *tx };
        let key = if key_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(key_ptr, key_len) }
        };
        tx_ref.tx.delete(key);
        clear_last_error();
        NAI_FJALL_OK
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_prefix_scan(
    tx: *const FjallTxHandleBox,
    prefix_ptr: *const u8,
    prefix_len: usize,
    limit: u32,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    run_ffi(|| {
        if tx.is_null()
            || !tx.is_aligned()
            || out_ptr.is_null()
            || !out_ptr.is_aligned()
            || out_len.is_null()
            || !out_len.is_aligned()
            || prefix_len > MAX_KEY_LEN
            || (prefix_len > 0 && prefix_ptr.is_null())
        {
            set_last_error("invalid arguments to nai_fjall_tx_prefix_scan");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `out_ptr` and `out_len` are valid.
        unsafe {
            *out_ptr = std::ptr::null_mut();
            *out_len = 0;
        }
        // SAFETY: `tx` is valid.
        let tx_ref = unsafe { &*tx };
        let prefix = if prefix_len == 0 {
            &[][..]
        } else {
            // SAFETY: checked non-null and bounded above.
            unsafe { std::slice::from_raw_parts(prefix_ptr, prefix_len) }
        };
        let cap = if limit == 0 {
            None
        } else {
            Some(limit as usize)
        };
        match tx_ref.tx.scan_prefix(prefix, cap) {
            Ok(pairs) => match encode_kv_pairs(pairs) {
                Ok(buf) => {
                    clear_last_error();
                    let (p, l) = alloc_boxed_bytes(buf);
                    // SAFETY: `out_ptr` and `out_len` are valid.
                    unsafe {
                        *out_ptr = p;
                        *out_len = l;
                    }
                    NAI_FJALL_OK
                }
                Err(code) => code,
            },
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_commit_sync(tx: *mut FjallTxHandleBox) -> i32 {
    run_ffi(|| {
        if tx.is_null() || !tx.is_aligned() {
            set_last_error("invalid tx handle in nai_fjall_tx_commit_sync");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `tx` was allocated by `Box::into_raw` in `nai_fjall_tx_begin` and is consumed here.
        let boxed = unsafe { Box::from_raw(tx) };
        match boxed.tx.commit(true) {
            Ok(()) => {
                clear_last_error();
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_commit_buffered(tx: *mut FjallTxHandleBox) -> i32 {
    run_ffi(|| {
        if tx.is_null() || !tx.is_aligned() {
            set_last_error("invalid tx handle in nai_fjall_tx_commit_buffered");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        // SAFETY: `tx` was allocated by `Box::into_raw` in `nai_fjall_tx_begin` and is consumed here.
        let boxed = unsafe { Box::from_raw(tx) };
        match boxed.tx.commit(false) {
            Ok(()) => {
                clear_last_error();
                NAI_FJALL_OK
            }
            Err(e) => map_hotstore_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn nai_fjall_tx_rollback(tx: *mut FjallTxHandleBox) -> i32 {
    run_ffi(|| {
        if tx.is_null() {
            clear_last_error();
            return NAI_FJALL_OK;
        }
        if !tx.is_aligned() {
            set_last_error("unaligned tx handle in nai_fjall_tx_rollback");
            return NAI_FJALL_ERR_INVALID_ARG;
        }
        clear_last_error();
        // SAFETY: `tx` was allocated by `Box::into_raw` in `nai_fjall_tx_begin` and is consumed here.
        let boxed = unsafe { Box::from_raw(tx) };
        boxed.tx.rollback();
        NAI_FJALL_OK
    })
}
