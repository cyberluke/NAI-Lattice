use std::ffi::CStr;

use nai_lattice_fjall_ffi::{
    nai_fjall_abi_version, nai_fjall_close, nai_fjall_compact_all, nai_fjall_disk_space,
    nai_fjall_free_buf, nai_fjall_get, nai_fjall_last_error, nai_fjall_open, nai_fjall_prefix_scan,
    nai_fjall_tx_begin, nai_fjall_tx_commit_sync, nai_fjall_tx_delete, nai_fjall_tx_get,
    nai_fjall_tx_prefix_scan, nai_fjall_tx_put, nai_fjall_tx_rollback, FjallDbHandle,
    FjallTxHandleBox, NAI_FJALL_ABI_VERSION, NAI_FJALL_ERR_INVALID_ARG, NAI_FJALL_ERR_LOCKED,
    NAI_FJALL_ERR_TX_BUSY, NAI_FJALL_NOT_FOUND, NAI_FJALL_OK,
};

fn decode_scan(ptr: *const u8, len: usize) -> Vec<(Vec<u8>, Vec<u8>)> {
    if ptr.is_null() || len < 4 {
        return Vec::new();
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let count = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
    let mut off = 4usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let klen = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()) as usize;
        off += 4;
        let k = bytes[off..off + klen].to_vec();
        off += klen;
        let vlen = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()) as usize;
        off += 4;
        let v = bytes[off..off + vlen].to_vec();
        off += vlen;
        out.push((k, v));
    }
    out
}

#[test]
fn ffi_c_abi_bounds_transactions_lock_and_durability() {
    assert_eq!(nai_fjall_abi_version(), NAI_FJALL_ABI_VERSION);

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("ffi-db");
    let path_str = db_path.to_str().unwrap();

    // Null/invalid pointer checks.
    assert_eq!(
        nai_fjall_open(std::ptr::null(), 0, std::ptr::null_mut()),
        NAI_FJALL_ERR_INVALID_ARG
    );
    let err = unsafe { CStr::from_ptr(nai_fjall_last_error()) }
        .to_str()
        .unwrap();
    assert!(err.contains("invalid arguments"));

    // Open DB.
    let mut db: *mut FjallDbHandle = std::ptr::null_mut();
    assert_eq!(
        nai_fjall_open(path_str.as_ptr(), path_str.len(), &mut db),
        NAI_FJALL_OK
    );
    assert!(!db.is_null());

    // Second open on same path fails closed with NAI_FJALL_ERR_LOCKED.
    let mut db2: *mut FjallDbHandle = std::ptr::null_mut();
    assert_eq!(
        nai_fjall_open(path_str.as_ptr(), path_str.len(), &mut db2),
        NAI_FJALL_ERR_LOCKED
    );
    assert!(db2.is_null());

    // Begin tx, put, RYOW get/scan, rollback.
    let mut tx: *mut FjallTxHandleBox = std::ptr::null_mut();
    assert_eq!(nai_fjall_tx_begin(db, &mut tx), NAI_FJALL_OK);
    // Re-entrant tx_begin on same thread fails fast.
    let mut tx_reentrant: *mut FjallTxHandleBox = std::ptr::null_mut();
    assert_eq!(
        nai_fjall_tx_begin(db, &mut tx_reentrant),
        NAI_FJALL_ERR_TX_BUSY
    );

    assert_eq!(
        nai_fjall_tx_put(tx, b"p:1".as_ptr(), 3, b"v1".as_ptr(), 2),
        NAI_FJALL_OK
    );
    let mut val_ptr: *mut u8 = std::ptr::null_mut();
    let mut val_len: usize = 0;
    assert_eq!(
        nai_fjall_tx_get(tx, b"p:1".as_ptr(), 3, &mut val_ptr, &mut val_len),
        NAI_FJALL_OK
    );
    assert_eq!(unsafe { std::slice::from_raw_parts(val_ptr, val_len) }, b"v1");
    nai_fjall_free_buf(val_ptr, val_len);

    assert_eq!(nai_fjall_tx_rollback(tx), NAI_FJALL_OK);

    // Rolled back key is absent.
    assert_eq!(
        nai_fjall_get(db, b"p:1".as_ptr(), 3, &mut val_ptr, &mut val_len),
        NAI_FJALL_NOT_FOUND
    );

    // Commit SyncAll with put + delete + prefix scan.
    let mut tx2: *mut FjallTxHandleBox = std::ptr::null_mut();
    assert_eq!(nai_fjall_tx_begin(db, &mut tx2), NAI_FJALL_OK);
    assert_eq!(
        nai_fjall_tx_put(tx2, b"p:1".as_ptr(), 3, b"alpha".as_ptr(), 5),
        NAI_FJALL_OK
    );
    assert_eq!(
        nai_fjall_tx_put(tx2, b"p:2".as_ptr(), 3, b"beta".as_ptr(), 4),
        NAI_FJALL_OK
    );
    assert_eq!(
        nai_fjall_tx_put(tx2, b"p:3".as_ptr(), 3, b"gamma".as_ptr(), 5),
        NAI_FJALL_OK
    );
    assert_eq!(
        nai_fjall_tx_delete(tx2, b"p:2".as_ptr(), 3),
        NAI_FJALL_OK
    );

    let mut scan_ptr: *mut u8 = std::ptr::null_mut();
    let mut scan_len: usize = 0;
    assert_eq!(
        nai_fjall_tx_prefix_scan(tx2, b"p:".as_ptr(), 2, 0, &mut scan_ptr, &mut scan_len),
        NAI_FJALL_OK
    );
    let pairs = decode_scan(scan_ptr, scan_len);
    nai_fjall_free_buf(scan_ptr, scan_len);
    assert_eq!(
        pairs,
        vec![
            (b"p:1".to_vec(), b"alpha".to_vec()),
            (b"p:3".to_vec(), b"gamma".to_vec()),
        ]
    );
    assert_eq!(nai_fjall_tx_commit_sync(tx2), NAI_FJALL_OK);

    let mut disk_bytes: u64 = 0;
    assert_eq!(nai_fjall_disk_space(db, &mut disk_bytes), NAI_FJALL_OK);
    assert!(disk_bytes > 0);
    assert_eq!(nai_fjall_compact_all(db), NAI_FJALL_OK);
    assert_eq!(nai_fjall_close(db), NAI_FJALL_OK);

    // Reopen and verify persistence via prefix_scan.
    let mut db_reopen: *mut FjallDbHandle = std::ptr::null_mut();
    assert_eq!(
        nai_fjall_open(path_str.as_ptr(), path_str.len(), &mut db_reopen),
        NAI_FJALL_OK
    );
    assert_eq!(
        nai_fjall_prefix_scan(
            db_reopen,
            b"p:".as_ptr(),
            2,
            10,
            &mut scan_ptr,
            &mut scan_len
        ),
        NAI_FJALL_OK
    );
    let pairs_after = decode_scan(scan_ptr, scan_len);
    nai_fjall_free_buf(scan_ptr, scan_len);
    assert_eq!(
        pairs_after,
        vec![
            (b"p:1".to_vec(), b"alpha".to_vec()),
            (b"p:3".to_vec(), b"gamma".to_vec()),
        ]
    );
    assert_eq!(nai_fjall_close(db_reopen), NAI_FJALL_OK);
}
