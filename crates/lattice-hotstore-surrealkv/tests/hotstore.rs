//! SurrealKV HotStore end-to-end tests.

use nai_lattice_hotstore::{HotStore, HotKey, HotValue, Keyspace};

#[test]
fn hotstore_roundtrip_scan_and_idempotency() {
    let dir = tempfile::tempdir().unwrap();
    let store = nai_lattice_hotstore_surrealkv::SurrealKvHotStore::open(
        nai_lattice_hotstore_surrealkv::SurrealKvOptions::new(dir.path().join("db")),
    )
    .unwrap();

    // Roundtrip.
    store
        .put(&HotKey(b"entity/person/1".to_vec()), &HotValue(b"{}\0".to_vec()))
        .unwrap();
    let got = store.get(&HotKey(b"entity/person/1".to_vec())).unwrap().unwrap();
    assert_eq!(got.0.as_slice(), b"{}\0");
    assert!(store.exists(&HotKey(b"entity/person/1".to_vec())).unwrap());
    assert!(!store.exists(&HotKey(b"missing".to_vec())).unwrap());

    // Scan prefix: put more under entity/, ensure prefix scan isolates it.
    store.put(&HotKey(b"entity/person/2".to_vec()), &HotValue(b"b".to_vec())).unwrap();
    store.put(&HotKey(b"email/message/1".to_vec()), &HotValue(b"c".to_vec())).unwrap();
    let entity = store.scan_prefix(b"entity/").unwrap();
    assert_eq!(entity.len(), 2);

    // Keyspace typed JSON helpers + counter increment.
    let ks = Keyspace::new(&store);
    ks.put_json(["projection", "idx", "checkpoint"], &42u64).unwrap();
    let v: Option<u64> = ks.get_json(["projection", "idx", "checkpoint"]).unwrap();
    assert_eq!(v, Some(42));

    let ctr = HotKey(b"runtime/counter".to_vec());
    assert_eq!(store.increment(&ctr).unwrap(), 1);
    assert_eq!(store.increment(&ctr).unwrap(), 2);

    // Delete.
    assert!(store.delete(&HotKey(b"entity/person/2".to_vec())).unwrap());
    assert!(!store.exists(&HotKey(b"entity/person/2".to_vec())).unwrap());
}
// ---------------------------------------------------------------------------
// P0.1 — deterministic resource destruction
// ---------------------------------------------------------------------------

use std::sync::Arc;

use nai_lattice_hotstore_surrealkv::{SurrealKvHotStore, SurrealKvOptions};

fn open_at(db: &std::path::Path, durable: bool) -> SurrealKvHotStore {
    let mut opts = SurrealKvOptions::new(db.to_path_buf());
    opts.durable = durable;
    SurrealKvHotStore::open(opts).expect("open surrealkv store")
}

#[test]
fn close_releases_directory_for_immediate_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");

    // Repeated open -> write -> close -> reopen on Windows proves the file
    // locks are actually released, not merely hidden behind a background drop.
    for round in 0..25u32 {
        let mut store = open_at(&db, true);
        let key = HotKey(format!("round/{round}").into_bytes());
        store
            .put(&key, &HotValue(format!("value-{round}").into_bytes()))
            .unwrap();
        if round > 0 {
            let previous = HotKey(format!("round/{}", round - 1).into_bytes());
            assert_eq!(
                store.get(&previous).unwrap().unwrap().0,
                format!("value-{}", round - 1).into_bytes(),
                "round {round} lost the previous close's data"
            );
        }
        store.flush().unwrap();
        store.close().unwrap();
        // Idempotent, and a closed store reports errors instead of panicking.
        store.close().unwrap();
        assert!(store.get(&key).is_err(), "closed store still serves reads");
    }

    let store = open_at(&db, true);
    for round in 0..25u32 {
        let key = HotKey(format!("round/{round}").into_bytes());
        assert_eq!(
            store.get(&key).unwrap().unwrap().0,
            format!("value-{round}").into_bytes()
        );
    }
}

#[test]
fn concurrent_owner_release_uses_the_closer_path() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");

    for round in 0..10u32 {
        let store: Arc<dyn HotStore> = Arc::new(open_at(&db, true));
        store
            .put(&HotKey(b"seed".to_vec()), &HotValue(b"1".to_vec()))
            .unwrap();

        let mut handles = Vec::new();
        for _ in 0..8 {
            let clone = Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                assert_eq!(
                    clone.get(&HotKey(b"seed".to_vec())).unwrap().unwrap().0,
                    b"1".to_vec()
                );
                drop(clone);
            }));
        }
        drop(store);
        for handle in handles {
            handle.join().unwrap();
        }

        // The final release happened on an arbitrary thread; reopening from
        // this one only succeeds if the closer thread finished the close.
        let reopened = open_at(&db, true);
        assert_eq!(
            reopened.get(&HotKey(b"seed".to_vec())).unwrap().unwrap().0,
            b"1".to_vec()
        );
        drop(reopened);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn drop_inside_async_executor_never_panics_and_releases() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");

    for round in 0..10u32 {
        let db_for_task = db.clone();
        tokio::spawn(async move {
            let store = open_at(&db_for_task, true);
            store
                .put(
                    &HotKey(format!("async/{round}").into_bytes()),
                    &HotValue(b"ok".to_vec()),
                )
                .unwrap();
            // The store is dropped here, on a Tokio worker thread: the exact
            // context that used to panic when the runtime was destroyed.
        })
        .await
        .unwrap();

        let reopened = open_at(&db, true);
        assert_eq!(
            reopened
                .get(&HotKey(format!("async/{round}").into_bytes()))
                .unwrap()
                .unwrap()
                .0,
            b"ok".to_vec()
        );
    }
}

#[test]
fn flush_makes_eventual_writes_survive_close() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    {
        // durable=false uses Eventual commits, which need an explicit barrier.
        let store = open_at(&db, false);
        store
            .put(&HotKey(b"batched/1".to_vec()), &HotValue(b"a".to_vec()))
            .unwrap();
        store.flush().unwrap();
    }
    let reopened = open_at(&db, false);
    assert_eq!(
        reopened.get(&HotKey(b"batched/1".to_vec())).unwrap().unwrap().0,
        b"a".to_vec()
    );
}
