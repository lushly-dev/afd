//! Audience matching, per-update authorizer delivery draining, and revocation dispatch.

use super::*;

impl ResourceSubscriptionHub {
    fn matches_selector(
        &self,
        sub: &ActiveSubscriber,
        selector: Option<&ResourceAudienceSelector>,
        uri: Option<&str>,
    ) -> bool {
        let Some(selector) = selector else {
            return true;
        };
        let caller = if let Some(uri) = uri {
            let st = sub
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.legacy_uri_callers
                .get(uri)
                .cloned()
                .unwrap_or_else(|| sub.caller.clone())
        } else {
            sub.caller.clone()
        };
        match selector {
            ResourceAudienceSelector::Descriptor(desc) => {
                desc.matches(caller.credentials.as_deref())
            }
            ResourceAudienceSelector::Predicate(pred) => {
                match std::panic::catch_unwind(AssertUnwindSafe(|| pred(&caller))) {
                    Ok(matched) => matched,
                    Err(panic) => {
                        self.report_error(format!(
                            "audience predicate panicked: {}",
                            panic_text(&panic)
                        ));
                        false
                    }
                }
            }
        }
    }

    fn is_token_expired(&self, sub: &ActiveSubscriber) -> bool {
        if sub.kind != SubscriberKind::ModernHttp {
            return false;
        }
        let Some(creds) = &sub.caller.credentials else {
            return false;
        };
        i128::from(creds.expires_at) * 1000 <= i128::from(self.now_ms())
    }

    pub(super) fn dispatch_update(
        self: &Arc<Self>,
        uri: &str,
        selector: Option<&ResourceAudienceSelector>,
    ) {
        let snapshot: Vec<Arc<ActiveSubscriber>> = {
            let guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.subscribers.values().cloned().collect()
        };

        for sub in snapshot {
            let subscribed = {
                let st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                !st.closed && st.uris.contains(uri)
            };
            if !subscribed {
                continue;
            }
            if !self.matches_selector(&sub, selector, Some(uri)) {
                continue;
            }

            // Post-expiry guard (RS5): never emit after `credentials.expires_at`.
            if self.is_token_expired(&sub) {
                if self.take_and_release_subscriber(sub.id).is_some() {
                    sub.sink.terminate(true);
                }
                continue;
            }

            if sub.kind == SubscriberKind::ModernHttp && self.options.authorizer.is_some() {
                if let Some(creds) = sub.caller.credentials.as_ref() {
                    let (overflow, should_spawn) = {
                        let mut st = sub
                            .state
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if st.closed {
                            continue;
                        }
                        let total_pending = st.pending_auth_uris.len()
                            + st.auth_in_flight_count
                            + sub.sink.pending_count();
                        if total_pending >= self.options.max_pending_events {
                            st.pending_auth_uris.clear();
                            (true, false)
                        } else {
                            st.pending_auth_uris.push_back(uri.to_owned());
                            let spawn = !st.auth_draining;
                            if spawn {
                                st.auth_draining = true;
                            }
                            (false, spawn)
                        }
                    };
                    if overflow {
                        if self.take_and_release_subscriber(sub.id).is_some() {
                            sub.sink.terminate(false);
                        }
                        continue;
                    }
                    if should_spawn {
                        let hub = Arc::clone(self);
                        let sub_clone = Arc::clone(&sub);
                        let creds = Arc::clone(creds);
                        // Spawn on the subscriber's Tokio runtime so `notify_resource_updated`
                        // and bus callbacks work safely from any OS thread.
                        sub.runtime.spawn(async move {
                            hub.drain_authorized_deliveries(sub_clone, creds).await;
                        });
                    }
                    continue;
                }
            }
            sub.sink.send_update(uri);
        }
    }

    async fn drain_authorized_deliveries(
        self: Arc<Self>,
        sub: Arc<ActiveSubscriber>,
        creds: Arc<Credentials>,
    ) {
        struct DrainGuard {
            sub: Arc<ActiveSubscriber>,
            armed: bool,
        }
        impl Drop for DrainGuard {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                let mut st = self
                    .sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                st.auth_draining = false;
                st.auth_in_flight_count = 0;
            }
        }

        let mut drain_guard = DrainGuard {
            sub: Arc::clone(&sub),
            armed: true,
        };
        let Some(authorizer) = self.options.authorizer.clone() else {
            let mut st = sub
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.auth_draining = false;
            st.auth_in_flight_count = 0;
            drain_guard.armed = false;
            return;
        };
        loop {
            let uri = {
                let mut st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if st.closed {
                    st.auth_draining = false;
                    st.auth_in_flight_count = 0;
                    drain_guard.armed = false;
                    return;
                }
                let Some(next_uri) = st.pending_auth_uris.pop_front() else {
                    // Clear `auth_draining` while holding `st` so a concurrent `dispatch_update`
                    // cannot push a URI, observe `auth_draining == true`, and skip spawning.
                    st.auth_draining = false;
                    st.auth_in_flight_count = 0;
                    drain_guard.armed = false;
                    return;
                };
                st.auth_in_flight_count = 1;
                next_uri
            };

            if self.is_token_expired(&sub) {
                if self.take_and_release_subscriber(sub.id).is_some() {
                    sub.sink.terminate(true);
                }
                return;
            }

            // RS5: re-check the host authorizer before each individual matching update, and catch
            // synchronous panics during hook invocation as well as panics during future polling.
            let decision = AssertUnwindSafe(async { authorizer(Arc::clone(&creds)).await })
                .catch_unwind()
                .await;

            if sub
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .closed
            {
                return;
            }
            if self.is_token_expired(&sub) {
                if self.take_and_release_subscriber(sub.id).is_some() {
                    sub.sink.terminate(true);
                }
                return;
            }

            let allowed = match decision {
                Ok(ResourceAuthorizerDecision::Allow) => true,
                Ok(ResourceAuthorizerDecision::Refuse { code, message }) => {
                    if code.is_empty() || message.is_empty() {
                        self.report_error("authorize hook returned an invalid decision");
                    }
                    false
                }
                Err(panic) => {
                    self.report_error(format!(
                        "authorize hook panicked during delivery: {}",
                        panic_text(&panic)
                    ));
                    false
                }
            };

            if !allowed {
                if self.take_and_release_subscriber(sub.id).is_some() {
                    // Drain any previously authorized updates already queued in the sink,
                    // while suppressing this refused update and all subsequent ones.
                    sub.sink.terminate_drain();
                }
                return;
            }

            let still_open = {
                let mut st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                st.auth_in_flight_count = 0;
                if st.closed {
                    st.auth_draining = false;
                    drain_guard.armed = false;
                    false
                } else {
                    true
                }
            };
            if !still_open {
                return;
            }
            sub.sink.send_update(&uri);
        }
    }

    pub(super) fn apply_revocation(&self, selector: &ResourceAudienceSelector) {
        let snapshot: Vec<Arc<ActiveSubscriber>> = {
            let guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.subscribers.values().cloned().collect()
        };
        for sub in snapshot {
            if sub.kind != SubscriberKind::ModernHttp {
                continue;
            }
            if sub
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .closed
            {
                continue;
            }
            if !self.matches_selector(&sub, Some(selector), None) {
                continue;
            }
            if self.take_and_release_subscriber(sub.id).is_some() {
                sub.sink.terminate(true);
            }
        }
    }
}
