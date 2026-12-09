//! Regression test: `Engine::close_store` clears `owns_store` before unlocking.

use loam_mail::engine::Engine;
use loam_mail::home::Home;

#[test]
fn close_store_clears_owns_store() {
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let engine = Engine::new(Some(home.clone()));
    engine.open_store().unwrap();
    assert!(engine.owns_store());

    engine.close_store();
    assert!(
        !engine.owns_store(),
        "close_store must clear owns_store before releasing HomeLock"
    );

    let engine2 = Engine::new(Some(home));
    engine2.open_store().unwrap();
    engine2.close_store();
}
