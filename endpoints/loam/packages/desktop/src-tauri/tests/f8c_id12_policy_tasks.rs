//! Regression test for F8c finding ID 12: plugin consent policy and `policy_changes` include
//! `engine.mount.tasks` and `engine.mount.commands.*.task_state`.

use loam_desktop::plugin_manifest::{self, Engine};
use loam_desktop::plugins_policy::{mount_policy, policy_changes};

fn engine_with_mount(mount: &str) -> Engine {
    let text = format!(
        r#"{{"plugin_manifest_version":1,"plugin":{{"id":"mail","title":"Mail","version":"0.1.0","description":"Mail."}},"apps":[{{"id":"mail","path":"apps/mail"}}],"engine":{{"id":"loam-mail","kind":"http-service","mount_app":"mail","service_mode":"login","artifacts":{{"linux-x64":{{"path":"engines/linux-x64/loam-mail","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}}}},"auth":{{"mode":"approver"}}{mount}}}}}"#
    );
    plugin_manifest::read(text.as_bytes())
        .expect("a valid manifest")
        .0
        .engine
        .expect("an engine")
}

#[test]
fn upgrade_enabling_tasks_and_task_state_appears_in_policy_changes() {
    let before = mount_policy(&engine_with_mount(
        r#","mount":{"labels":"per-part","approvals":"shell"}"#,
    ));
    let after = mount_policy(&engine_with_mount(
        r#","mount":{"labels":"per-part","approvals":"shell","tasks":true,"commands":{"mail-sync":{"expose":{"agent":true,"palette":true},"task_state":"mail-status"}}}"#,
    ));

    let after_json = serde_json::to_value(&after).expect("serialize policy");
    assert_eq!(after_json["tasks"], serde_json::Value::Bool(true));

    let lines: Vec<String> = policy_changes(&before, &after)
        .into_iter()
        .map(|c| format!("{}: {} → {}", c.what, c.previous, c.new))
        .collect();
    assert_eq!(
        lines,
        vec![
            "Background tasks: not allowed → allowed".to_owned(),
            "Command mail-sync: not listed → exposed to agent, palette; task state mail-status"
                .to_owned(),
        ]
    );
}
