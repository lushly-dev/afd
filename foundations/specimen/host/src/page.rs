//! One page's CDP session: its environment, scenario targets and actions with Playwright's
//! actionability checks, and evaluation. The checks, fill and retry intervals are
//! Playwright 1.65's; `host.test.ts` fails when the pinned release moves without them.

use crate::a11y_expect::check_a11y_node;
use crate::aria;
use crate::cdp::Cdp;
use crate::console::exception_text;
use crate::keyboard::Keyboard;
use anyhow::{Result, anyhow};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::time::sleep;

/// Playwright's headless default font families (`Page.setFontFamilies`) for this platform.
fn font_families() -> Value {
    if cfg!(target_os = "macos") {
        json!({
            "fontFamilies": { "standard": "Times", "fixed": "Courier", "serif": "Times", "sansSerif": "Helvetica", "cursive": "Apple Chancery", "fantasy": "Papyrus" },
            "forScripts": [
                { "script": "jpan", "fontFamilies": { "standard": "Hiragino Kaku Gothic ProN", "fixed": "Osaka-Mono", "serif": "Hiragino Mincho ProN", "sansSerif": "Hiragino Kaku Gothic ProN" } },
                { "script": "hang", "fontFamilies": { "standard": "Apple SD Gothic Neo", "serif": "AppleMyungjo", "sansSerif": "Apple SD Gothic Neo" } },
                { "script": "hans", "fontFamilies": { "standard": ",PingFang SC,STHeiti", "serif": "Songti SC", "sansSerif": ",PingFang SC,STHeiti", "cursive": "Kaiti SC" } },
                { "script": "hant", "fontFamilies": { "standard": ",PingFang TC,Heiti TC", "serif": "Songti TC", "sansSerif": ",PingFang TC,Heiti TC", "cursive": "Kaiti TC" } }
            ]
        })
    } else if cfg!(windows) {
        json!({
            "fontFamilies": { "standard": "Times New Roman", "fixed": "Consolas", "serif": "Times New Roman", "sansSerif": "Arial", "cursive": "Comic Sans MS", "fantasy": "Impact" },
            "forScripts": [
                { "script": "cyrl", "fontFamilies": { "standard": "Times New Roman", "fixed": "Courier New", "serif": "Times New Roman", "sansSerif": "Arial" } },
                { "script": "arab", "fontFamilies": { "fixed": "Courier New", "sansSerif": "Segoe UI" } },
                { "script": "grek", "fontFamilies": { "standard": "Times New Roman", "fixed": "Courier New", "serif": "Times New Roman", "sansSerif": "Arial" } },
                { "script": "jpan", "fontFamilies": { "standard": ",Meiryo,Yu Gothic", "fixed": "MS Gothic", "serif": ",Yu Mincho,MS PMincho", "sansSerif": ",Meiryo,Yu Gothic" } },
                { "script": "hang", "fontFamilies": { "standard": "Malgun Gothic", "fixed": "Gulimche", "serif": "Batang", "sansSerif": "Malgun Gothic", "cursive": "Gungsuh" } },
                { "script": "hans", "fontFamilies": { "standard": "Microsoft YaHei", "fixed": "NSimsun", "serif": "Simsun", "sansSerif": "Microsoft YaHei", "cursive": "KaiTi" } },
                { "script": "hant", "fontFamilies": { "standard": "Microsoft JhengHei", "fixed": "MingLiU", "serif": "PMingLiU", "sansSerif": "Microsoft JhengHei", "cursive": "DFKai-SB" } }
            ]
        })
    } else {
        json!({
            "fontFamilies": { "standard": "Times New Roman", "fixed": "Monospace", "serif": "Times New Roman", "sansSerif": "Arial", "cursive": "Comic Sans MS", "fantasy": "Impact" }
        })
    }
}

#[derive(Deserialize)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
}

pub const FRAME: &str = "new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))";
/// Helpers from Playwright's injected script, prefixed to the functions run on a target. Two
/// are Specimen's: the follow-label list adds `[role=switch]`, a labelled control like the
/// checkbox and radio roles it lists, and `delegated` fills a `delegatesFocus` host's control.
const HELPERS: &str = r#"
    const tagName = (element) => typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
    const parentOrHost = (element) => element.parentElement || (element.parentNode && element.parentNode.nodeType === 11 && element.parentNode.host) || null;
    const retarget = (node, behavior) => {
        let element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        if (!element) return null;
        if (behavior === 'none') return element;
        if (!element.matches('input, textarea, select') && !element.isContentEditable)
            element = element.closest('button, [role=button], [role=checkbox], [role=radio]') || element;
        if (behavior === 'follow-label' && !element.matches('a, input, textarea, button, select, option, optgroup, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]') && !element.isContentEditable) {
            const label = element.closest('label');
            if (label && label.control) element = label.control;
        }
        return element;
    };
    const visibleText = (node) => {
        const range = node.ownerDocument.createRange();
        range.selectNode(node);
        const rect = range.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };
    const visible = (element) => {
        const style = getComputedStyle(element);
        if (style.display === 'contents') {
            for (let child = element.firstChild; child; child = child.nextSibling) {
                if (child.nodeType === 1 && visible(child)) return true;
                if (child.nodeType === 3 && visibleText(child)) return true;
            }
            return false;
        }
        if (!element.checkVisibility() || style.visibility !== 'visible') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };
    const disabledRoles = ['application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem'];
    const ariaDisabledInChain = (element) => {
        const value = (element.getAttribute('aria-disabled') || '').toLowerCase();
        if (value === 'true') return true;
        if (value === 'false') return false;
        const parent = parentOrHost(element);
        return parent ? ariaDisabledInChain(parent) : false;
    };
    const nativelyDisabled = (element) => {
        if (tagName(element).includes('-') && typeof element.matches === 'function') {
            try { if (element.matches(':disabled')) return true; } catch {}
        }
        if (!['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP'].includes(tagName(element))) return false;
        if (element.hasAttribute('disabled')) return true;
        if (tagName(element) === 'OPTION' && element.closest('OPTGROUP[DISABLED]')) return true;
        const fieldset = element.closest('FIELDSET[DISABLED]');
        if (!fieldset) return false;
        const legend = fieldset.querySelector(':scope > LEGEND');
        return !legend || !legend.contains(element);
    };
    const disabled = (element, role) => nativelyDisabled(element) || (disabledRoles.includes(role) && ariaDisabledInChain(element));
    const readonlyRoles = ['checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox', 'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid'];
    const readonly = (element, role, axReadonly) => {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName(element))) return element.hasAttribute('readonly');
        if (readonlyRoles.includes(role)) return (element.getAttribute('aria-readonly') || '').toLowerCase() === 'true' || Boolean(axReadonly);
        if (element.isContentEditable) return false;
        return 'error';
    };
    const inert = (element) => {
        for (let node = element; node; node = parentOrHost(node)) if (node.hasAttribute('inert')) return true;
        return false;
    };
    // The control a fill of a `delegatesFocus` host reaches inside its shadow root.
    const delegated = (element) => {
        if (tagName(element) === 'INPUT' || tagName(element) === 'TEXTAREA' || element.isContentEditable) return element;
        if (!element.shadowRoot || !element.shadowRoot.delegatesFocus) return element;
        for (const candidate of element.shadowRoot.querySelectorAll('input, textarea, [contenteditable]')) {
            if (tagName(candidate) === 'INPUT' || tagName(candidate) === 'TEXTAREA' || candidate.isContentEditable) return candidate;
        }
        return element;
    };
"#;
/// Returns the element Playwright checks `enabled` and `editable` on; for a fill, the control it
/// changes, which may be inside a `delegatesFocus` host's shadow root.
const FOLLOW_LABEL: &str = "function (fill) { HELPERS; const element = retarget(this, 'follow-label'); return fill && element ? delegated(element) : element; }";
/// Returns the `delegatesFocus` host of the control a fill changes, or nothing when the fill
/// changes the element itself.
const DELEGATING_HOST: &str = "function () { HELPERS; const element = retarget(this, 'follow-label'); return element && delegated(element) !== element ? element : null; }";
/// Playwright's `checkElementStates`: `"ok"`, the first missing state, or a thrown error.
/// `ax` is the ARIA role and readonly state of the element `FOLLOW_LABEL` returns, and
/// `fill` says it was asked for a fill, so the same control is checked here; `hostAx` is the ARIA
/// state of that control's `delegatesFocus` host, whose own disabled and read-only states (DOM
/// attributes or `ElementInternals.ariaReadOnly`) also hold a fill.
const STATES: &str = r#"async function (states, ax, fill, hostAx) {
    HELPERS;
    if (!this.isConnected) throw new Error('Element is not attached to the DOM');
    if (states.includes('stable')) {
        const element = retarget(this, 'no-follow-label');
        const rect = () => { const box = element.getBoundingClientRect(); return [box.top, box.left, box.width, box.height].join(); };
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(rect())));
        if ((await frame()) !== (await frame())) return 'stable';
    }
    for (const state of states) {
        if (state === 'stable') continue;
        const element = retarget(this, state === 'visible' ? 'none' : 'follow-label');
        if (!element || !element.isConnected) throw new Error('Element is not attached to the DOM');
        if (state === 'visible' && !visible(element)) return 'visible';
        // A fill waits on the control it changes, which may be inside a host's shadow root. A
        // host that is itself disabled (form-associated, in a disabled fieldset, or
        // `aria-disabled` under its role) or `aria-readonly` still holds it.
        const control = state !== 'visible' && fill ? delegated(element) : element;
        const hosted = control !== element;
        const off = disabled(control, ax.role) || (hosted && disabled(element, hostAx.role));
        if (state === 'enabled' && off) return 'enabled';
        if (state === 'non-inert' && inert(control)) return 'non-inert';
        if (state === 'editable') {
            const value = readonly(control, ax.role, ax.readonly);
            if (value === 'error') throw new Error('Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]');
            if (off || value || (hosted && readonly(element, hostAx.role, hostAx.readonly) === true)) return 'editable';
        }
    }
    return 'ok';
}"#;
/// Playwright's `expectHitTarget`: whether the element under the point is the target or inside
/// it, across shadow roots and slots.
const HIT_TARGET: &str = r#"function (x, y) {
    HELPERS;
    const enclosingRoot = (element) => { let node = element; while (node.parentNode) node = node.parentNode; return node.nodeType === 11 || node.nodeType === 9 ? node : undefined; };
    const roots = [];
    for (let parent = this; parent; ) {
        const root = enclosingRoot(parent);
        if (!root) break;
        roots.push(root);
        if (root.nodeType === 9) break;
        parent = root.host;
    }
    let hit;
    for (let index = roots.length - 1; index >= 0; index--) {
        const root = roots[index];
        const elements = root.elementsFromPoint(x, y);
        const single = root.elementFromPoint(x, y);
        if (single && elements[0] && parentOrHost(single) === elements[0] && getComputedStyle(single).display === 'contents') elements.unshift(single);
        if (elements[0] && elements[1] === single && roots.slice(index).some((candidate) => candidate.host === elements[0])) elements.shift();
        const inner = elements[0];
        if (!inner) break;
        hit = inner;
        if (index && inner !== roots[index - 1].host) break;
    }
    while (hit && hit !== this) hit = hit.assignedSlot || parentOrHost(hit);
    return hit === this;
}"#;
/// Playwright's fill: set the value of value-typed inputs, otherwise select the text for input.
const FILL: &str = r#"function (value) {
    HELPERS;
    let element = retarget(this, 'follow-label');
    if (!element) throw new Error('Element is not attached to the DOM');
    element = delegated(element);
    if (tagName(element) === 'INPUT') {
        const type = element.type.toLowerCase();
        const set = ['color', 'date', 'time', 'datetime-local', 'month', 'range', 'week'];
        const typed = ['', 'email', 'number', 'password', 'search', 'tel', 'text', 'url'];
        if (!set.includes(type) && !typed.includes(type)) throw new Error(`Input of type "${type}" cannot be filled`);
        if (type === 'number') {
            value = value.trim();
            if (Number.isNaN(Number(value))) throw new Error('Cannot type text into input[type=number]');
        }
        if (set.includes(type)) {
            value = value.trim();
            element.focus();
            element.value = value;
            element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
            return 'done';
        }
        element.select();
        element.focus();
        return 'needsinput';
    }
    if (tagName(element) === 'TEXTAREA') {
        element.selectionStart = 0;
        element.selectionEnd = element.value.length;
        element.focus();
        return 'needsinput';
    }
    if (!element.isContentEditable) throw new Error('Element is not an <input>, <textarea> or [contenteditable] element');
    let focusTarget = element;
    while (focusTarget.isContentEditable && focusTarget.parentElement?.isContentEditable) focusTarget = focusTarget.parentElement;
    focusTarget.focus();
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return 'needsinput';
}"#;
/// Playwright's retry intervals for actionability.
const RETRIES: &[u64] = &[0, 20, 100, 100, 500];

pub struct Page<'a> {
    pub cdp: &'a Cdp,
    pub session: String,
    /// What an action is waiting for, so a deadline that cancels the wait can name it.
    pub waiting: Waiting,
}

/// The actionability state an action last found missing. An action clears it when it finishes;
/// a deadline that cancels the action leaves it for the deadline's message.
#[derive(Clone, Default)]
pub struct Waiting(Arc<Mutex<Option<String>>>);

impl Waiting {
    fn set(&self, value: Option<String>) {
        *self.0.lock().unwrap() = value;
    }

    /// The suffix, clearing it, for a timeout that reports the wait itself, so a later deadline
    /// does not name it again.
    pub fn take_suffix(&self) -> String {
        let suffix = self.suffix();
        self.set(None);
        suffix
    }

    /// `": target 'name' is not enabled"`, or nothing when no action is waiting.
    pub fn suffix(&self) -> String {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .map(|reason| format!(": {reason}"))
            .unwrap_or_default()
    }
}

/// The ARIA role and readonly state Chromium computes for an element from its accessibility tree
/// (covering `ElementInternals.ariaReadOnly` as well as DOM `aria-readonly`).
#[derive(Debug, Default, PartialEq, Eq, serde::Serialize)]
struct AxState {
    role: String,
    readonly: bool,
}

fn ax_state_from_tree(tree: &Value) -> AxState {
    let Some(node) = tree.pointer("/nodes/0") else {
        return AxState::default();
    };
    let raw_role = node
        .pointer("/role/value")
        .and_then(Value::as_str)
        .unwrap_or("");
    let role = aria::normalize_role(raw_role);
    let states = aria::extract_states(node).unwrap_or_default();
    AxState {
        role,
        readonly: states.readonly == Some(true),
    }
}

/// Playwright's wording for a state an element is missing.
fn unmet(state: &str) -> &str {
    match state {
        "visible" => "is not visible",
        "enabled" => "is not enabled",
        "editable" => "is not editable",
        "non-inert" => "is inert",
        "stable" => "is not stable",
        _ => "is not actionable",
    }
}

impl Page<'_> {
    pub async fn send(&self, method: &str, params: Value) -> Result<Value> {
        self.cdp.send(Some(&self.session), method, params).await
    }

    fn checked(result: Value) -> Result<Value> {
        match result.get("exceptionDetails") {
            Some(details) => Err(anyhow!("{}", exception_text(details))),
            None => Ok(result),
        }
    }

    /// Evaluate an expression, awaiting a returned promise, and return its JSON value.
    pub async fn evaluate(&self, expression: &str) -> Result<Value> {
        let result = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": expression, "awaitPromise": true, "returnByValue": true }),
            )
            .await?;
        Ok(Self::checked(result)?
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// Call a function with `this` bound to the object, its `HELPERS;` replaced by the helpers.
    async fn call_on(
        &self,
        object: &str,
        function: &str,
        args: Value,
        by_value: bool,
    ) -> Result<Value> {
        let function = function.replacen("HELPERS;", HELPERS, 1);
        let result = self
            .send(
                "Runtime.callFunctionOn",
                json!({ "objectId": object, "functionDeclaration": function, "arguments": args, "returnByValue": by_value, "awaitPromise": true }),
            )
            .await?;
        Self::checked(result)
    }

    pub async fn call(&self, object: &str, function: &str, args: Value) -> Result<Value> {
        Ok(self
            .call_on(object, function, args, true)
            .await?
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub async fn root_object_id(&self) -> Result<String> {
        let found = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": "document.querySelector('#specimen-root')", "returnByValue": false }),
            )
            .await?;
        Self::checked(found)?
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .map(String::from)
            .ok_or_else(|| anyhow!("The bench page has no #specimen-root"))
    }

    /// The ARIA role and readonly state Chromium computes for an element: its
    /// accessibility tree's, with `image` written as ARIA's `img`.
    async fn ax_state(&self, object: &str) -> Result<AxState> {
        let tree = self
            .send(
                "Accessibility.getPartialAXTree",
                json!({ "objectId": object, "fetchRelatives": false }),
            )
            .await?;
        Ok(ax_state_from_tree(&tree))
    }

    pub async fn root_backend_id(&self) -> Result<i64> {
        let found = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": "document.querySelector('#specimen-root')", "returnByValue": false }),
            )
            .await?;
        let object = Self::checked(found)?
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .map(String::from)
            .ok_or_else(|| anyhow!("The bench page has no #specimen-root"))?;
        let described = self
            .send("DOM.describeNode", json!({ "objectId": object }))
            .await?;
        described
            .pointer("/node/backendNodeId")
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow!("The bench page has no #specimen-root"))
    }

    /// The DOM under `root`, whole, through open and closed shadow roots.
    pub async fn subtree(&self, root: i64) -> Result<Value> {
        let mut described = self
            .send(
                "DOM.describeNode",
                json!({ "backendNodeId": root, "depth": -1, "pierce": true }),
            )
            .await?;
        Ok(described
            .get_mut("node")
            .map(Value::take)
            .unwrap_or(Value::Null))
    }

    /// Resolve a declared target to the one element it must identify.
    pub async fn target(&self, name: &str, target: &Value) -> Result<String> {
        let (count, object) = if let Some(selector) = target.get("selector").and_then(Value::as_str)
        {
            let found = self
                .send(
                    "Runtime.evaluate",
                    json!({ "expression": format!("window.__specimen.locate({})", serde_json::to_string(selector)?), "returnByValue": false }),
                )
                .await?;
            let list = Self::checked(found)?
                .pointer("/result/objectId")
                .and_then(Value::as_str)
                .map(String::from)
                .ok_or_else(|| anyhow!("Target query failed: {name}"))?;
            let count = self
                .call(&list, "function () { return this.length; }", json!([]))
                .await?
                .as_u64()
                .unwrap_or(0);
            let object = if count == 1 {
                self.send(
                    "Runtime.callFunctionOn",
                    json!({ "objectId": list, "functionDeclaration": "function () { return this[0]; }" }),
                )
                .await?
                .pointer("/result/objectId")
                .and_then(Value::as_str)
                .map(String::from)
            } else {
                None
            };
            (count, object)
        } else {
            // Chromium names ARIA's `img` role `image`. Names compare after whitespace normalization.
            let roles = target_cdp_roles(target);
            let name_match = NameMatch::from_target(target);
            let root = self.root_backend_id().await?;
            let queries = futures::future::try_join_all(roles.iter().map(|role| {
                self.send(
                    "Accessibility.queryAXTree",
                    json!({ "backendNodeId": root, "role": role }),
                )
            }))
            .await?;
            let mut seen = HashSet::new();
            let mut nodes = Vec::new();
            for found in &queries {
                for node in filter_ax_nodes(
                    found.get("nodes").and_then(Value::as_array),
                    root,
                    &name_match,
                ) {
                    if let Some(backend) = node.get("backendDOMNodeId").and_then(Value::as_i64)
                        && seen.insert(backend)
                    {
                        nodes.push(node);
                    }
                }
            }
            // A modal `<dialog>` opened via `showModal()` makes `#specimen-root` inert in
            // Blink's AXTree and hoists the dialog directly under `RootWebArea`, so
            // `Accessibility.queryAXTree` rooted at `#specimen-root` finds nothing. Fall back
            // to the full AXTree scoped to `#specimen-root`'s DOM subtree (through shadow roots).
            if nodes.is_empty() && !roles.is_empty() {
                let (subtree, full_tree) = futures::future::try_join(
                    self.subtree(root),
                    self.send("Accessibility.getFullAXTree", json!({})),
                )
                .await?;
                let allowed = backend_ids(&subtree);
                for node in filter_full_ax_nodes(
                    full_tree.get("nodes").and_then(Value::as_array),
                    root,
                    &allowed,
                    &roles,
                    &name_match,
                ) {
                    if let Some(backend) = node.get("backendDOMNodeId").and_then(Value::as_i64)
                        && seen.insert(backend)
                    {
                        nodes.push(node);
                    }
                }
            }
            let object = if nodes.len() == 1 {
                match nodes[0].get("backendDOMNodeId") {
                    Some(backend) => self
                        .send("DOM.resolveNode", json!({ "backendNodeId": backend }))
                        .await?
                        .pointer("/object/objectId")
                        .and_then(Value::as_str)
                        .map(String::from),
                    None => None,
                }
            } else {
                None
            };
            (nodes.len() as u64, object)
        };
        check_target_match(name, target, count, object).map_err(anyhow::Error::from)
    }

    /// The point Playwright clicks: the middle of the element's first content quad that keeps
    /// an area after clipping to the viewport.
    async fn point(&self, object: &str) -> Result<Option<(f64, f64)>> {
        let quads = self
            .send("DOM.getContentQuads", json!({ "objectId": object }))
            .await?;
        let viewport = self
            .evaluate("({ width: innerWidth, height: innerHeight })")
            .await?;
        let limit = |key: &str| viewport.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        let (width, height) = (limit("width"), limit("height"));
        let quad = quads
            .get("quads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|quad| {
                let values: Vec<f64> = quad.as_array()?.iter().filter_map(Value::as_f64).collect();
                if values.len() != 8 {
                    return None;
                }
                let points: Vec<(f64, f64)> = values
                    .chunks(2)
                    .map(|point| (point[0].clamp(0.0, width), point[1].clamp(0.0, height)))
                    .collect();
                let area = (0..4)
                    .map(|index| {
                        let (a, b) = (points[index], points[(index + 1) % 4]);
                        (a.0 * b.1 - b.0 * a.1) / 2.0
                    })
                    .sum::<f64>()
                    .abs();
                (area > 0.99).then_some(points)
            })
            .next();
        Ok(quad.map(|points| {
            (
                points.iter().map(|point| point.0).sum::<f64>() / 4.0,
                points.iter().map(|point| point.1).sum::<f64>() / 4.0,
            )
        }))
    }

    /// Wait, with Playwright's retry intervals, until the element has the action's states
    /// (and, for pointer actions, receives the pointer). Bounded by the render deadline, whose
    /// message names the state still missing.
    async fn actionable(
        &self,
        name: &str,
        target: &Value,
        kind: &str,
    ) -> Result<(String, Option<(f64, f64)>)> {
        let result = self.wait_actionable(name, target, kind).await;
        self.waiting.set(None);
        result
    }

    /// The ARIA state of the element `FOLLOW_LABEL` returns, or default when it returns none.
    async fn follow_label_state(&self, object: &str, fill: bool) -> Result<AxState> {
        self.state_of(object, FOLLOW_LABEL, json!([{ "value": fill }]))
            .await
    }

    /// The ARIA state of the element `function` returns on `object`, or default when it returns none.
    async fn state_of(&self, object: &str, function: &str, args: Value) -> Result<AxState> {
        let labelled = self
            .call_on(object, function, args, false)
            .await?
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .map(String::from);
        match &labelled {
            Some(labelled) => self.ax_state(labelled).await,
            None => Ok(AxState::default()),
        }
    }

    async fn wait_actionable(
        &self,
        name: &str,
        target: &Value,
        kind: &str,
    ) -> Result<(String, Option<(f64, f64)>)> {
        let states: &[&str] = match kind {
            "click" => &["visible", "enabled", "stable", "non-inert"],
            "hover" => &["visible", "stable"],
            _ => &["visible", "enabled", "editable", "non-inert"],
        };
        let mut object = self.target(name, target).await?;
        for attempt in 0.. {
            if attempt > 0 {
                sleep(Duration::from_millis(
                    RETRIES[(attempt - 1).min(RETRIES.len() - 1)],
                ))
                .await;
            }
            let ax = self.follow_label_state(&object, kind == "fill").await?;
            // A fill also checks the host of a delegated control, under the host's own role.
            let host_ax = if kind == "fill" {
                self.state_of(&object, DELEGATING_HOST, json!([])).await?
            } else {
                AxState::default()
            };
            let verdict = match self
                .call(
                    &object,
                    STATES,
                    json!([
                        { "value": states },
                        { "value": ax },
                        { "value": kind == "fill" },
                        { "value": host_ax }
                    ]),
                )
                .await
            {
                Ok(verdict) => verdict,
                // Playwright resolves the target again when it was replaced.
                Err(error) if format!("{error:#}").contains("not attached") => {
                    object = self.target(name, target).await?;
                    continue;
                }
                Err(error) => return Err(error),
            };
            if let Some(state) = verdict.as_str().filter(|state| *state != "ok") {
                self.waiting
                    .set(Some(format!("target '{name}' {}", unmet(state))));
                continue;
            }
            if kind == "fill" {
                return Ok((object, None));
            }
            let _ = self
                .send("DOM.scrollIntoViewIfNeeded", json!({ "objectId": object }))
                .await;
            let Some((x, y)) = self.point(&object).await? else {
                self.waiting
                    .set(Some(format!("target '{name}' is not in the viewport")));
                continue;
            };
            let hit = self
                .call(&object, HIT_TARGET, json!([{ "value": x }, { "value": y }]))
                .await?;
            if hit.as_bool() == Some(true) {
                return Ok((object, Some((x, y))));
            }
            self.waiting.set(Some(format!(
                "target '{name}' does not receive pointer events"
            )));
        }
        unreachable!()
    }

    pub async fn mouse(&self, kind: &str, x: f64, y: f64) -> Result<()> {
        let event = match kind {
            "mouseMoved" => {
                json!({ "type": kind, "x": x, "y": y, "button": "none", "buttons": 0, "modifiers": 0 })
            }
            "mousePressed" => {
                json!({ "type": kind, "x": x, "y": y, "button": "left", "buttons": 1, "clickCount": 1, "modifiers": 0 })
            }
            _ => {
                json!({ "type": kind, "x": x, "y": y, "button": "left", "buttons": 0, "clickCount": 1, "modifiers": 0 })
            }
        };
        self.send("Input.dispatchMouseEvent", event)
            .await
            .map(|_| ())
    }

    /// An explicit command: the page's plugin runner called on the resolved target, discarding its
    /// return value so runners returning non-serializable or cyclic objects do not break scenarios.
    pub async fn command(&self, command: &Value, targets: &Value) -> Result<()> {
        let name = command
            .get("target")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("A command step names no target"))?;
        let target = targets
            .get(name)
            .ok_or_else(|| anyhow!("Command step refers to an undeclared target"))?;
        let object = self.target(name, target).await?;
        self.call(
            &object,
            "async function (runner, name, input) { await window.__specimen.command(this, runner, name, input); }",
            json!([
                { "value": command.get("runner") },
                { "value": command.get("name") },
                { "value": command.get("input").cloned().unwrap_or(Value::Null) }
            ]),
        )
        .await
        .map(|_| ())
    }

    /// Run a plugin command for a job driver and return its JSON-serializable value, supporting
    /// the implicit `"root"` target fallback when `"root"` is not declared in `targets`.
    pub async fn command_value(&self, command: &Value, targets: &Value) -> Result<Value> {
        let name = command
            .get("target")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("A command step names no target"))?;
        let object = if let Some(target) = targets.get(name) {
            self.target(name, target).await?
        } else if name == "root" {
            self.root_object_id().await?
        } else {
            return Err(anyhow!("Command step refers to an undeclared target"));
        };
        self.call(
            &object,
            "async function (runner, name, input) { return await window.__specimen.command(this, runner, name, input); }",
            json!([
                { "value": command.get("runner") },
                { "value": command.get("name") },
                { "value": command.get("input").cloned().unwrap_or(Value::Null) }
            ]),
        )
        .await
    }

    pub async fn act(
        &self,
        action: &Value,
        targets: &Value,
        keyboard: &mut Keyboard,
    ) -> Result<()> {
        if let Some(chord) = action.get("press").and_then(Value::as_str) {
            if let Some(name) = action.get("target").and_then(Value::as_str) {
                let target = targets
                    .get(name)
                    .ok_or_else(|| anyhow!("Scenario action refers to an undeclared target"))?;
                let object = self.target(name, target).await?;
                let focused = self
                    .call(
                        &object,
                        "function () { this.focus(); for (let active = document.activeElement; active; active = active.shadowRoot?.activeElement ?? null) { if (active === this) return true; } return false; }",
                        json!([]),
                    )
                    .await?;
                if focused != Value::Bool(true) {
                    return Err(anyhow!(
                        "Target '{name}' could not receive focus before pressing \"{chord}\""
                    ));
                }
            }
            keyboard.press_chord(self, chord).await?;
            self.evaluate(FRAME).await?;
            return Ok(());
        }
        let (kind, name) = ["click", "focus", "hover", "fill"]
            .iter()
            .find_map(|kind| {
                action
                    .get(*kind)
                    .and_then(Value::as_str)
                    .map(|name| (*kind, name))
            })
            .ok_or_else(|| anyhow!("Unsupported scenario action"))?;
        let target = targets
            .get(name)
            .ok_or_else(|| anyhow!("Scenario action refers to an undeclared target"))?;
        match kind {
            "click" | "hover" => {
                let (_, point) = self.actionable(name, target, kind).await?;
                let (x, y) = point.unwrap_or_default();
                self.mouse("mouseMoved", x, y).await?;
                if kind == "click" {
                    self.mouse("mousePressed", x, y).await?;
                    self.mouse("mouseReleased", x, y).await?;
                }
            }
            "focus" => {
                let object = self.target(name, target).await?;
                self.call(&object, "function () { this.focus(); }", json!([]))
                    .await?;
            }
            _ => {
                let (object, _) = self.actionable(name, target, "fill").await?;
                let value = action.get("value").and_then(Value::as_str).unwrap_or("");
                let state = self
                    .call(&object, FILL, json!([{ "value": value }]))
                    .await?;
                if state.as_str() == Some("needsinput") {
                    if value.is_empty() {
                        for kind in ["keyDown", "keyUp"] {
                            self.send(
                                "Input.dispatchKeyEvent",
                                json!({ "type": kind, "key": "Delete", "code": "Delete", "windowsVirtualKeyCode": 46, "nativeVirtualKeyCode": 46 }),
                            )
                            .await?;
                        }
                    } else {
                        self.send("Input.insertText", json!({ "text": value }))
                            .await?;
                    }
                }
            }
        }
        // Include callbacks already queued for the next frame and their microtasks.
        self.evaluate(FRAME).await?;
        Ok(())
    }

    /// Resolve a target, retrying `TARGET_NOT_FOUND` until `deadline` so elements that mount or
    /// open asynchronously after a prior action still resolve within the expectation budget.
    async fn target_until(&self, name: &str, target: &Value, deadline: Instant) -> Result<String> {
        retry_not_found(deadline, || self.target(name, target)).await
    }

    /// Evaluate a portable `a11y` expectation against Chromium's accessibility tree, polling up
    /// to `timeoutMs` (default 1000 ms).
    async fn expect_a11y(
        &self,
        name: &str,
        target: &Value,
        expectation: &Value,
    ) -> Result<(String, Value)> {
        let a11y = expectation
            .get("a11y")
            .ok_or_else(|| anyhow!("a11y expectation is missing its assertions"))?;
        let timeout_ms = expectation
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(1000);
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let object = self.target_until(name, target, deadline).await?;
            let partial = self
                .send(
                    "Accessibility.getPartialAXTree",
                    json!({ "objectId": object, "fetchRelatives": false }),
                )
                .await?;
            let node = partial
                .pointer("/nodes/0")
                .ok_or_else(|| anyhow!("Target '{name}' has no accessibility node"))?;
            let raw_role = node
                .pointer("/role/value")
                .and_then(Value::as_str)
                .unwrap_or("");
            let observed_role = aria::normalize_role(raw_role);
            let observed_name = normalize_name(
                node.pointer("/name/value")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            let observed_states = aria::extract_states(node).unwrap_or_default();
            match check_a11y_node(name, a11y, &observed_role, &observed_name, &observed_states) {
                Ok(detail) => return Ok((object, detail)),
                Err(message) if Instant::now() >= deadline => return Err(anyhow!(message)),
                Err(_) => sleep(Duration::from_millis(10)).await,
            }
        }
    }

    /// Give the page the declared event targets that exist now. One that does not exist yet may
    /// by a later step; one that never does is reported with the capture.
    pub async fn bind_event_targets(&self, mounted: &Value, targets: &Value) -> Result<()> {
        let declared = mounted.get("events").and_then(Value::as_array);
        for name in declared
            .into_iter()
            .flatten()
            .filter_map(|event| event.get("target").and_then(Value::as_str))
        {
            let Some(target) = targets.get(name) else {
                continue;
            };
            if let Ok(object) = self.target(name, target).await {
                self.call(
                    &object,
                    "function (name) { window.__specimen.bindEventTarget(name, this); }",
                    json!([{ "value": name }]),
                )
                .await?;
            }
        }
        Ok(())
    }

    /// Execute one non-capture native scenario step (`expect`, `command`, or `action`).
    pub async fn run_step(
        &self,
        mounted: &Value,
        targets: &Value,
        events_declared: bool,
        step: &Value,
        keyboard: &mut Keyboard,
    ) -> Result<()> {
        if events_declared {
            let id = step.get("id").cloned().unwrap_or(Value::Null);
            self.bind_event_targets(mounted, targets).await?;
            self.evaluate(&format!("window.__specimen.stepStarted({id})"))
                .await?;
        }
        if let Some(expectation) = step.get("expect") {
            // An event expectation reads the history; an a11y expectation reads CDP's AX tree;
            // any other reads its target in the page.
            if expectation.get("a11y").is_some() {
                let name = expectation
                    .get("target")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("a11y expectation names no target"))?;
                let target = targets.get(name).cloned().unwrap_or(Value::Null);
                let (object, detail) = self.expect_a11y(name, &target, expectation).await?;
                self.call(
                    &object,
                    "function (expectation, detail) { return window.__specimen.expect(expectation, this, detail); }",
                    json!([{ "value": expectation }, { "value": detail }]),
                )
                .await?;
                return Ok(());
            }
            if expectation.get("event").is_some() {
                if let Some(name) = expectation.get("target").and_then(Value::as_str) {
                    let target = targets.get(name).cloned().unwrap_or(Value::Null);
                    let object = self.target(name, &target).await?;
                    self.call(
                        &object,
                        "function (name) { window.__specimen.bindEventTarget(name, this); }",
                        json!([{ "value": name }]),
                    )
                    .await?;
                }
                self.evaluate(&format!("window.__specimen.expect({expectation})"))
                    .await?;
                return Ok(());
            }
            match expectation.get("target").and_then(Value::as_str) {
                Some(name) => {
                    let target = targets.get(name).cloned().unwrap_or(Value::Null);
                    let timeout_ms = expectation
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(1000);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    let object = self.target_until(name, &target, deadline).await?;
                    let remaining_ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis() as u64;
                    let mut bounded = expectation.clone();
                    if let Some(obj) = bounded.as_object_mut() {
                        obj.insert("timeoutMs".to_string(), json!(remaining_ms));
                    }
                    self.call(
                        &object,
                        "function (expectation) { return window.__specimen.expect(expectation, this); }",
                        json!([{ "value": bounded }]),
                    )
                    .await?;
                }
                None => {
                    self.evaluate(&format!("window.__specimen.expect({expectation})"))
                        .await?;
                }
            }
            return Ok(());
        }
        if let Some(command) = step.get("command") {
            self.command(command, targets).await?;
            return Ok(());
        }
        self.act(
            step.get("action").unwrap_or(&Value::Null),
            targets,
            keyboard,
        )
        .await
    }

    pub async fn steps(&self, mounted: &Value, checkpoint: &str) -> Result<()> {
        let targets = mounted.get("targets").cloned().unwrap_or(json!({}));
        let events_declared = mounted
            .get("events")
            .and_then(Value::as_array)
            .is_some_and(|events| !events.is_empty());
        if events_declared {
            self.bind_event_targets(mounted, &targets).await?;
        }
        if checkpoint == "mount" {
            return Ok(());
        }
        let steps = mounted
            .get("scenario")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if checkpoint != "after-run"
            && !steps
                .iter()
                .any(|step| step.get("capture").and_then(Value::as_str) == Some(checkpoint))
        {
            return Err(anyhow!("Checkpoint not found: {checkpoint}"));
        }
        let mut keyboard = Keyboard::default();
        for step in steps {
            if let Some(capture) = step.get("capture").and_then(Value::as_str) {
                if capture == checkpoint {
                    return Ok(());
                }
                continue;
            }
            self.run_step(mounted, &targets, events_declared, &step, &mut keyboard)
                .await?;
        }
        Ok(())
    }
}

/// The color scheme and `prefers-contrast` a theme emulates: high contrast is Playwright's
/// `colorScheme: 'light'` with `contrast: 'more'`.
fn theme_media(theme: &str) -> (&'static str, &'static str) {
    match theme {
        "dark" => ("dark", "no-preference"),
        "high-contrast" => ("light", "more"),
        _ => ("light", "no-preference"),
    }
}

/// The page environment Playwright gives a new page in a context with these options.
pub async fn prepare(page: &Page<'_>, context: &Value) -> Result<Viewport> {
    let locale = context
        .get("locale")
        .and_then(Value::as_str)
        .unwrap_or("en-US");
    // Chromium accepts these once per page.
    let once = [
        ("Page.enable", json!({})),
        ("Log.enable", json!({})),
        ("Runtime.enable", json!({})),
        (
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": true }),
        ),
        (
            "Emulation.setUserAgentOverride",
            json!({ "userAgent": "", "acceptLanguage": locale }),
        ),
        ("Emulation.setLocaleOverride", json!({ "locale": locale })),
        ("Page.setFontFamilies", font_families()),
    ];
    // Sent together, as Playwright does; Chromium applies a session's commands in order.
    futures::future::try_join_all(
        once.iter()
            .map(|(method, params)| page.send(method, params.clone())),
    )
    .await?;
    // Playwright 1.65 gives a page's dedicated workers its user agent override too, so a
    // worker's `navigator.language` is the context's locale.
    page.cdp
        .attach_workers(
            &page.session,
            vec![(
                "Emulation.setUserAgentOverride".into(),
                json!({ "userAgent": "", "acceptLanguage": locale }),
            )],
        )
        .await?;
    emulate(page, context).await
}

/// The viewport and media emulation. A retained story's own context is applied again with
/// this once the page has settled it; its locale is the request's.
pub async fn emulate(page: &Page<'_>, context: &Value) -> Result<Viewport> {
    let viewport: Viewport =
        serde_json::from_value(context.get("viewport").cloned().unwrap_or(Value::Null))
            .map_err(|error| anyhow!("Invalid viewport: {error}"))?;
    let theme = context
        .get("theme")
        .and_then(Value::as_str)
        .unwrap_or("light");
    // A retained story's theme is applied by its own decorators; media keep the defaults.
    let browser_default =
        context.get("themeMedia").and_then(Value::as_str) == Some("browser-default");
    let (scheme, contrast) = theme_media(if browser_default { "light" } else { theme });
    let motion = context
        .get("reducedMotion")
        .and_then(Value::as_str)
        .unwrap_or("no-preference");
    if let Some(pointer) = context.get("pointer").and_then(Value::as_str) {
        page.send(
            "Emulation.setTouchEmulationEnabled",
            json!({ "enabled": pointer == "coarse" }),
        )
        .await?;
    }
    let commands = [
        (
            "Emulation.setDeviceMetricsOverride",
            json!({ "mobile": false, "width": viewport.width, "height": viewport.height, "screenWidth": viewport.width, "screenHeight": viewport.height, "deviceScaleFactor": 1, "screenOrientation": { "angle": 0, "type": "landscapePrimary" } }),
        ),
        (
            "Emulation.setEmulatedMedia",
            json!({ "media": "", "features": [
                { "name": "prefers-color-scheme", "value": scheme },
                { "name": "prefers-reduced-motion", "value": motion },
                { "name": "forced-colors", "value": "" },
                { "name": "prefers-contrast", "value": contrast }
            ] }),
        ),
    ];
    futures::future::try_join_all(
        commands
            .iter()
            .map(|(method, params)| page.send(method, params.clone())),
    )
    .await?;
    Ok(viewport)
}

/// Playwright's `normalizeWhiteSpace`: no zero-width spaces or soft hyphens, trimmed, inner
/// whitespace collapsed to one space.
pub(crate) fn normalize_name(name: &str) -> String {
    let stripped: String = name
        .chars()
        .filter(|c| !matches!(c, '\u{200b}' | '\u{ad}'))
        .collect();
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The backend ids of the DOM nodes in `node`, a subtree from `Page::subtree`, through open and
/// closed shadow roots.
pub fn backend_ids(node: &Value) -> std::collections::HashSet<i64> {
    let mut ids = std::collections::HashSet::new();
    let mut pending: Vec<&Value> = vec![node];
    while let Some(node) = pending.pop() {
        ids.extend(node.get("backendNodeId").and_then(Value::as_i64));
        for key in ["children", "shadowRoots"] {
            pending.extend(
                node.get(key)
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten(),
            );
        }
    }
    ids
}

/// Structured failure when a declared target does not identify a single element.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetError {
    NotFound {
        name: String,
        target: String,
    },
    Ambiguous {
        name: String,
        target: String,
        count: u64,
    },
}

impl TargetError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "TARGET_NOT_FOUND",
            Self::Ambiguous { .. } => "TARGET_AMBIGUOUS",
        }
    }

    pub fn suggestion(&self) -> String {
        match self {
            Self::NotFound { .. } => {
                "Point again in the review page, or name a role and name that exist.".to_string()
            }
            Self::Ambiguous { count, .. } => format!(
                "Matched {count} elements; add a name, narrow the selector, or point in the review page."
            ),
        }
    }

    pub fn details(&self) -> Value {
        match self {
            Self::NotFound { name, .. } if name.is_empty() => json!({ "count": 0 }),
            Self::NotFound { name, .. } => json!({ "count": 0, "target": name }),
            Self::Ambiguous { name, count, .. } if name.is_empty() => json!({ "count": count }),
            Self::Ambiguous { name, count, .. } => json!({ "count": count, "target": name }),
        }
    }
}

impl std::fmt::Display for TargetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound { name, target } if name.is_empty() => {
                write!(f, "Target ({target}) matched no elements")
            }
            Self::NotFound { name, target } => {
                write!(f, "Target '{name}' ({target}) matched no elements")
            }
            Self::Ambiguous {
                name,
                target,
                count,
            } if name.is_empty() => {
                write!(f, "Target ({target}) matched {count} elements; expected 1")
            }
            Self::Ambiguous {
                name,
                target,
                count,
            } => write!(
                f,
                "Target '{name}' ({target}) matched {count} elements; expected 1"
            ),
        }
    }
}

impl std::error::Error for TargetError {}

fn cdp_role_name(role: &str) -> String {
    let lower = role.to_ascii_lowercase();
    if lower == "img" {
        "image".to_string()
    } else {
        lower
    }
}

/// Extract deduplicated CDP role names from `{ role: string | string[] }`.
fn target_cdp_roles(target: &Value) -> Vec<String> {
    let mut roles = Vec::new();
    match target.get("role") {
        Some(Value::String(role)) if !role.is_empty() => {
            roles.push(cdp_role_name(role));
        }
        Some(Value::Array(items)) => {
            for item in items {
                if let Some(role) = item.as_str()
                    && !role.is_empty()
                {
                    let mapped = cdp_role_name(role);
                    if !roles.contains(&mapped) {
                        roles.push(mapped);
                    }
                }
            }
        }
        _ => {}
    }
    roles
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NameMatch {
    Any,
    Exact(String),
    StartsWith(String),
    Contains(String),
}

impl NameMatch {
    fn from_target(target: &Value) -> Self {
        if let Some(name) = target.get("name").and_then(Value::as_str) {
            Self::Exact(normalize_name(name))
        } else if let Some(prefix) = target.get("nameStartsWith").and_then(Value::as_str) {
            Self::StartsWith(prefix.to_string())
        } else if let Some(substr) = target.get("nameContains").and_then(Value::as_str) {
            Self::Contains(substr.to_string())
        } else {
            Self::Any
        }
    }

    fn matches(&self, observed: &str) -> bool {
        let normalized = normalize_name(observed);
        match self {
            Self::Any => true,
            Self::Exact(wanted) => normalized == *wanted,
            Self::StartsWith(prefix) => normalized.starts_with(prefix.as_str()),
            Self::Contains(substr) => normalized.contains(substr.as_str()),
        }
    }
}

pub(crate) fn describe_target(target: &Value) -> String {
    if let Some(selector) = target.get("selector").and_then(Value::as_str) {
        return format!("selector {selector:?}");
    }
    let role_part = match target.get("role") {
        Some(Value::String(role)) => Some(format!("role {role:?}")),
        Some(Value::Array(items)) => {
            let names: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
            Some(format!("role {names:?}"))
        }
        _ => None,
    };
    if let Some(role_part) = role_part {
        if let Some(name) = target.get("name").and_then(Value::as_str) {
            return format!("{role_part}, name {name:?}");
        }
        if let Some(prefix) = target.get("nameStartsWith").and_then(Value::as_str) {
            return format!("{role_part}, nameStartsWith {prefix:?}");
        }
        if let Some(substr) = target.get("nameContains").and_then(Value::as_str) {
            return format!("{role_part}, nameContains {substr:?}");
        }
        return role_part;
    }
    "unspecified target".to_string()
}

fn filter_ax_nodes(nodes: Option<&Vec<Value>>, root: i64, matcher: &NameMatch) -> Vec<Value> {
    nodes
        .into_iter()
        .flatten()
        .filter(|node| {
            !node
                .get("ignored")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .filter(|node| {
            node.get("backendDOMNodeId")
                .and_then(Value::as_i64)
                .is_some_and(|id| id != root)
        })
        .filter(|node| {
            let name = node
                .pointer("/name/value")
                .and_then(Value::as_str)
                .unwrap_or("");
            matcher.matches(name)
        })
        .cloned()
        .collect()
}

fn filter_full_ax_nodes(
    nodes: Option<&Vec<Value>>,
    root: i64,
    allowed: &HashSet<i64>,
    roles: &[String],
    matcher: &NameMatch,
) -> Vec<Value> {
    filter_ax_nodes(nodes, root, matcher)
        .into_iter()
        .filter(|node| {
            node.get("backendDOMNodeId")
                .and_then(Value::as_i64)
                .is_some_and(|id| allowed.contains(&id))
        })
        .filter(|node| {
            let mapped = cdp_role_name(
                node.pointer("/role/value")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            roles.contains(&mapped)
        })
        .collect()
}

fn check_target_match(
    name: &str,
    target: &Value,
    count: u64,
    object: Option<String>,
) -> std::result::Result<String, TargetError> {
    match (count, object) {
        (1, Some(object)) => Ok(object),
        (0, _) | (1, None) => Err(TargetError::NotFound {
            name: name.to_string(),
            target: describe_target(target),
        }),
        (count, _) => Err(TargetError::Ambiguous {
            name: name.to_string(),
            target: describe_target(target),
            count,
        }),
    }
}

async fn retry_not_found<F, Fut>(deadline: Instant, mut resolve: F) -> Result<String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    loop {
        match resolve().await {
            Ok(object) => return Ok(object),
            Err(err)
                if matches!(
                    err.downcast_ref::<TargetError>(),
                    Some(TargetError::NotFound { .. })
                ) && Instant::now() < deadline =>
            {
                sleep(Duration::from_millis(10)).await;
            }
            Err(err) => return Err(err),
        }
    }
}

#[cfg(test)]
#[path = "page_tests.rs"]
mod tests;
