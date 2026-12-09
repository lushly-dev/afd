//! Regression test: `Engine::close_store` refuses to reopen the store afterward.

use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::store::StoreError;

#[test]
fn close_store_refuses_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let engine = Engine::new(Some(home));
    engine.open_store().unwrap();
    engine.close_store();
    assert!(
        matches!(engine.open_store(), Err(StoreError::InUse)),
        "closed engine must refuse to reopen the store"
    );
}
