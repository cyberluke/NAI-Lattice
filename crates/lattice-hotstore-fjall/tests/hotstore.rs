//! Fjall HotStore roundtrip test (parity with SurrealKV adapter).

use nai_lattice_hotstore::{HotKey, HotStore, HotStoreError, HotValue, Keyspace};

#[test]
fn fjall_hotstore_roundtrip_scan_and_counters() {
    let dir = tempfile::tempdir().unwrap();
    let store = nai_lattice_hotstore_fjall::FjallHotStore::open(
        nai_lattice_hotstore_fjall::FjallOptions::new(dir.path().join("db")),
    )
    .unwrap();

    store.put(&HotKey(b"entity/person/1".to_vec()), &HotValue(b"a".to_vec())).unwrap();
    store.put(&HotKey(b"entity/person/2".to_vec()), &HotValue(b"b".to_vec())).unwrap();
    store.put(&HotKey(b"email/message/1".to_vec()), &HotValue(b"c".to_vec())).unwrap();

    assert_eq!(
        store.get(&HotKey(b"entity/person/1".to_vec())).unwrap().unwrap().0,
        b"a".to_vec()
    );
    assert!(store.exists(&HotKey(b"entity/person/2".to_vec())).unwrap());
    assert!(!store.exists(&HotKey(b"missing".to_vec())).unwrap());

    let entity = store.scan_prefix(b"entity/").unwrap();
    assert_eq!(entity.len(), 2);

    let ks = Keyspace::new(&store);
    ks.put_json(["projection", "idx", "checkpoint"], &7u64).unwrap();
    assert_eq!(ks.get_json::<_, _, u64>(["projection", "idx", "checkpoint"]).unwrap(), Some(7));

    let ctr = HotKey(b"runtime/counter".to_vec());
    assert_eq!(store.increment(&ctr).unwrap(), 1);
    assert_eq!(store.increment(&ctr).unwrap(), 2);

    assert!(store.delete(&HotKey(b"entity/person/2".to_vec())).unwrap());
    assert!(!store.exists(&HotKey(b"entity/person/2".to_vec())).unwrap());
}

#[test]
fn fjall_tx_store_exclusive_lock_and_multi_profile_isolation() {
    use nai_lattice_hotstore_fjall::{FjallTxOptions, FjallTxStore};

    let dir = tempfile::tempdir().unwrap();
    let profile_a = dir.path().join("profile-a");
    let profile_b = dir.path().join("profile-b");

    let store_a = FjallTxStore::open(FjallTxOptions::new(profile_a.clone())).unwrap();
    let store_b = FjallTxStore::open(FjallTxOptions::new(profile_b.clone())).unwrap();

    // Second open on the same canonical profile directory must fail closed (`Locked`).
    let second_a = FjallTxStore::open(FjallTxOptions::new(profile_a.clone()));
    assert!(second_a.is_err(), "expected second open on locked profile-a to fail");
    let err_msg = format!("{}", second_a.unwrap_err());
    assert!(
        err_msg.contains("locked"),
        "expected locked error, got: {err_msg}"
    );

    // Independent profiles operate concurrently without crosstalk.
    store_a
        .write_tx(true, |tx| {
            tx.insert(b"app_settings:vision", b"{\"profile\":\"a\"}");
            Ok(())
        })
        .unwrap();
    store_b
        .write_tx(true, |tx| {
            tx.insert(b"app_settings:vision", b"{\"profile\":\"b\"}");
            Ok(())
        })
        .unwrap();

    assert_eq!(
        store_a.get(b"app_settings:vision").unwrap().unwrap(),
        b"{\"profile\":\"a\"}"
    );
    assert_eq!(
        store_b.get(b"app_settings:vision").unwrap().unwrap(),
        b"{\"profile\":\"b\"}"
    );

    // Dropping store_a releases the directory lock so profile-a can be reopened.
    drop(store_a);
    let reopened_a = FjallTxStore::open(FjallTxOptions::new(profile_a)).unwrap();
    assert_eq!(
        reopened_a.get(b"app_settings:vision").unwrap().unwrap(),
        b"{\"profile\":\"a\"}"
    );
}

#[test]
fn fjall_tx_store_rmw_isolation_rollback_and_sync_durability() {
    use nai_lattice_hotstore_fjall::{FjallTxOptions, FjallTxStore};

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("tx-db");

    {
        let store = FjallTxStore::open(FjallTxOptions::new(db_path.clone())).unwrap();

        // Seed initial state.
        store
            .write_tx(true, |tx| {
                tx.insert(b"counter:main", &0u64.to_le_bytes());
                tx.insert(b"temp:keep", b"v1");
                Ok(())
            })
            .unwrap();

        // Aborted transaction must leave committed state completely unchanged.
        let aborted: Result<(), HotStoreError> = store.write_tx(true, |tx| {
            tx.insert(b"counter:main", &999u64.to_le_bytes());
            tx.remove(b"temp:keep");
            assert_eq!(
                tx.get(b"counter:main")?.as_deref(),
                Some(&999u64.to_le_bytes()[..])
            );
            assert_eq!(tx.get(b"temp:keep")?, None);
            Err(HotStoreError::Backend("intentional rollback".into()))
        });
        assert!(aborted.is_err());
        assert_eq!(
            store.get(b"counter:main").unwrap().unwrap(),
            0u64.to_le_bytes()
        );
        assert_eq!(store.get(b"temp:keep").unwrap().unwrap(), b"v1");

        // Concurrent multi-thread RMW increments must serialize cleanly with zero lost updates.
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    for _ in 0..25 {
                        store
                            .write_tx(false, |tx| {
                                let cur = tx
                                    .get(b"counter:main")?
                                    .map(|b| u64::from_le_bytes(b[..8].try_into().unwrap()))
                                    .unwrap_or(0);
                                tx.insert(b"counter:main", &(cur + 1).to_le_bytes());
                                Ok(())
                            })
                            .unwrap();
                    }
                });
            }
        });

        // Final durable SyncAll commit.
        store
            .write_tx(true, |tx| {
                let cur = tx
                    .get(b"counter:main")?
                    .map(|b| u64::from_le_bytes(b[..8].try_into().unwrap()))
                    .unwrap_or(0);
                assert_eq!(cur, 200);
                tx.insert(b"durable:marker", b"synced-200");
                Ok(())
            })
            .unwrap();
    }

    // Reopen and verify SyncAll durability survived close/reopen.
    let reopened = FjallTxStore::open(FjallTxOptions::new(db_path)).unwrap();
    assert_eq!(
        reopened.get(b"counter:main").unwrap().unwrap(),
        200u64.to_le_bytes()
    );
    assert_eq!(
        reopened.get(b"durable:marker").unwrap().unwrap(),
        b"synced-200"
    );
}

#[test]
fn fjall_tx_store_secondary_index_and_browseros_workloads() {
    use nai_lattice_hotstore_fjall::{FjallTxOptions, FjallTxStore};

    let dir = tempfile::tempdir().unwrap();
    let store = FjallTxStore::open(FjallTxOptions::new(dir.path().join("workloads"))).unwrap();

    // 1. `providers_one_default`: atomic default swap with secondary pointer consistency.
    store
        .write_tx(true, |tx| {
            tx.insert(b"provider:prov_a", b"{\"id\":\"prov_a\",\"isDefault\":true}");
            tx.insert(b"provider:prov_b", b"{\"id\":\"prov_b\",\"isDefault\":false}");
            tx.insert(b"idx:provider_default", b"prov_a");
            Ok(())
        })
        .unwrap();

    store
        .write_tx(true, |tx| {
            let prev_default = tx.get(b"idx:provider_default")?.unwrap();
            assert_eq!(prev_default, b"prov_a");
            tx.insert(b"provider:prov_a", b"{\"id\":\"prov_a\",\"isDefault\":false}");
            tx.insert(b"provider:prov_b", b"{\"id\":\"prov_b\",\"isDefault\":true}");
            tx.insert(b"idx:provider_default", b"prov_b");
            Ok(())
        })
        .unwrap();
    assert_eq!(store.get(b"idx:provider_default").unwrap().unwrap(), b"prov_b");
    assert_eq!(
        store.get(b"provider:prov_a").unwrap().unwrap(),
        b"{\"id\":\"prov_a\",\"isDefault\":false}"
    );
    assert_eq!(
        store.get(b"provider:prov_b").unwrap().unwrap(),
        b"{\"id\":\"prov_b\",\"isDefault\":true}"
    );

    // 2. `assistant_moe_*`: atomic group + experts + persona reverse-link & cascade delete.
    store
        .write_tx(true, |tx| {
            tx.insert(b"persona:p1", b"{\"id\":\"p1\",\"moeLinks\":[\"g1:e1\"]}");
            tx.insert(b"moe_group:g1", b"{\"id\":\"g1\",\"name\":\"Reviewers\"}");
            tx.insert(b"moe_exp:g1:0000:e1", b"{\"id\":\"e1\",\"personaLinkId\":\"p1\"}");
            tx.insert(b"moe_exp:g1:0001:e2", b"{\"id\":\"e2\"}");
            Ok(())
        })
        .unwrap();
    assert_eq!(store.scan_prefix(b"moe_exp:g1:", None).unwrap().len(), 2);

    store
        .write_tx(true, |tx| {
            let experts = tx.scan_prefix(b"moe_exp:g1:", None)?;
            for (k, _) in experts {
                tx.remove(&k);
            }
            tx.remove(b"moe_group:g1");
            tx.insert(b"persona:p1", b"{\"id\":\"p1\",\"moeLinks\":[]}");
            Ok(())
        })
        .unwrap();
    assert!(store.scan_prefix(b"moe_exp:g1:", None).unwrap().is_empty());
    assert_eq!(store.get(b"moe_group:g1").unwrap(), None);

    // 3. `scheduled_job_runs`: atomic insert + prune to 15 newest runs.
    for i in 0u64..20 {
        let ts = 1_700_000_000_000u64 + i * 1000;
        let inv_ts = u64::MAX - ts;
        let run_key = format!("sched_run:job1:{inv_ts:020}:run_{i:02}");
        store
            .write_tx(true, |tx| {
                tx.insert(run_key.as_bytes(), format!("{{\"seq\":{i}}}").as_bytes());
                let all_runs = tx.scan_prefix(b"sched_run:job1:", None)?;
                for (stale_k, _) in all_runs.into_iter().skip(15) {
                    tx.remove(&stale_k);
                }
                Ok(())
            })
            .unwrap();
    }
    let kept = store.scan_prefix(b"sched_run:job1:", None).unwrap();
    assert_eq!(kept.len(), 15);
    assert!(
        String::from_utf8_lossy(&kept[0].0).ends_with("run_19"),
        "newest run should sort first"
    );
    assert!(
        String::from_utf8_lossy(&kept[14].0).ends_with("run_05"),
        "15th run should be run_05"
    );

    // 4 & 5. `nai_audio_analysis_job` lease claim + stale-worker fence token + atomic report & link completion.
    store
        .write_tx(true, |tx| {
            tx.insert(
                b"dsp_job:j1",
                b"state=snapshot_ready;attempt=0;fence=0;lease=0",
            );
            tx.insert(b"dsp_key:sha256_abc", b"j1");
            tx.insert(b"dsp_active:j1", b"1");
            Ok(())
        })
        .unwrap();

    // Worker 1 claims at t=1000 with 5-minute lease (301000).
    let fence1 = store
        .write_tx(true, |tx| {
            let val = String::from_utf8(tx.get(b"dsp_job:j1")?.unwrap()).unwrap();
            assert!(val.contains("lease=0"));
            tx.insert(
                b"dsp_job:j1",
                b"state=running;attempt=1;fence=1;lease=301000",
            );
            Ok(1u64)
        })
        .unwrap();
    assert_eq!(fence1, 1);

    // Worker 2 attempts claim at t=2000 (lease active -> denied) then succeeds after expiry at t=400000.
    let early_claim = store
        .write_tx(true, |tx| {
            let val = String::from_utf8(tx.get(b"dsp_job:j1")?.unwrap()).unwrap();
            let lease_until: u64 = val
                .split("lease=")
                .nth(1)
                .unwrap()
                .parse()
                .unwrap();
            if lease_until > 2000 {
                return Ok(None);
            }
            tx.insert(
                b"dsp_job:j1",
                b"state=running;attempt=2;fence=2;lease=700000",
            );
            Ok(Some(2u64))
        })
        .unwrap();
    assert_eq!(early_claim, None);

    let fence2 = store
        .write_tx(true, |tx| {
            let val = String::from_utf8(tx.get(b"dsp_job:j1")?.unwrap()).unwrap();
            let lease_until: u64 = val.split("lease=").nth(1).unwrap().parse().unwrap();
            assert!(lease_until < 400_000);
            tx.insert(
                b"dsp_job:j1",
                b"state=running;attempt=2;fence=2;lease=700000",
            );
            Ok(2u64)
        })
        .unwrap();
    assert_eq!(fence2, 2);

    // Stale Worker 1 (fence=1) must fail to complete; Worker 2 (fence=2) completes + writes report + conversation link atomically.
    let stale_complete = store.write_tx(true, |tx| {
        let val = String::from_utf8(tx.get(b"dsp_job:j1")?.unwrap()).unwrap();
        let active_fence: u64 = val
            .split("fence=")
            .nth(1)
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        if active_fence != fence1 {
            return Err(HotStoreError::Backend("stale_fence_token".into()));
        }
        Ok(())
    });
    assert!(stale_complete.is_err());

    store
        .write_tx(true, |tx| {
            let val = String::from_utf8(tx.get(b"dsp_job:j1")?.unwrap()).unwrap();
            let active_fence: u64 = val
                .split("fence=")
                .nth(1)
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .parse()
                .unwrap();
            assert_eq!(active_fence, fence2);
            tx.insert(
                b"dsp_job:j1",
                b"state=completed;attempt=2;fence=2;analysisId=an_1",
            );
            tx.remove(b"dsp_active:j1");
            tx.insert(b"dsp_report:an_1", b"{\"analysisId\":\"an_1\"}");
            tx.insert(
                b"dsp_link:conv_42:0000000000001000:an_1",
                b"{\"analysisId\":\"an_1\",\"jobId\":\"j1\"}",
            );
            Ok(())
        })
        .unwrap();

    assert_eq!(store.get(b"dsp_active:j1").unwrap(), None);
    assert!(store.get(b"dsp_report:an_1").unwrap().is_some());
    assert_eq!(store.scan_prefix(b"dsp_link:conv_42:", None).unwrap().len(), 1);

    // Ordered range scan check on conv links.
    let range = store
        .scan_range(b"dsp_link:conv_42:", Some(b"dsp_link:conv_42;"), 10)
        .unwrap();
    assert_eq!(range.len(), 1);
}

#[test]
fn fjall_tx_handle_ryow_scan_merge_and_rollback() {
    use nai_lattice_hotstore_fjall::{FjallTxOptions, FjallTxStore};

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("handle-db");
    let store = FjallTxStore::open(FjallTxOptions::new(db_path.clone())).unwrap();

    store
        .write_tx(true, |tx| {
            tx.insert(b"k:a", b"1");
            tx.insert(b"k:b", b"2");
            tx.insert(b"k:d", b"4");
            Ok(())
        })
        .unwrap();

    // Uncommitted rollback via FjallTxHandle.
    {
        let mut h = store.begin_tx().unwrap();
        h.delete(b"k:b");
        h.put(b"k:c", b"3");
        h.put(b"k:a", b"1-mod");
        let merged = h.scan_prefix(b"k:", None).unwrap();
        assert_eq!(
            merged,
            vec![
                (b"k:a".to_vec(), b"1-mod".to_vec()),
                (b"k:c".to_vec(), b"3".to_vec()),
                (b"k:d".to_vec(), b"4".to_vec()),
            ]
        );
        h.rollback();
    }
    assert_eq!(
        store.scan_prefix(b"k:", None).unwrap(),
        vec![
            (b"k:a".to_vec(), b"1".to_vec()),
            (b"k:b".to_vec(), b"2".to_vec()),
            (b"k:d".to_vec(), b"4".to_vec()),
        ]
    );

    // Committed SyncAll via FjallTxHandle.
    {
        let mut h = store.begin_tx().unwrap();
        h.delete(b"k:b");
        h.put(b"k:c", b"3");
        h.commit(true).unwrap();
    }
    drop(store);

    let reopened = FjallTxStore::open(FjallTxOptions::new(db_path)).unwrap();
    assert_eq!(
        reopened.scan_prefix(b"k:", None).unwrap(),
        vec![
            (b"k:a".to_vec(), b"1".to_vec()),
            (b"k:c".to_vec(), b"3".to_vec()),
            (b"k:d".to_vec(), b"4".to_vec()),
        ]
    );
}