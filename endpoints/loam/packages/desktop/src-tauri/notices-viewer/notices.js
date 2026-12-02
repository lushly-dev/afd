(() => {
	const root = document.documentElement;
	const heading = document.getElementById('product-heading');
	const subtitle = document.getElementById('product-subtitle');
	const themeSelect = document.getElementById('theme-select');
	const searchBar = document.getElementById('search-bar');
	const searchInput = document.getElementById('search-input');
	const searchStatus = document.getElementById('search-status');

	const tabs = {
		'third-party': {
			btn: document.getElementById('tab-third-party'),
			panel: document.getElementById('panel-third-party'),
			empty: document.getElementById('empty-third-party'),
			pre: document.getElementById('content-third-party'),
			url: '/notices/third-party.txt',
			fileName: 'THIRD_PARTY_NOTICES.txt',
			text: null,
			available: false,
		},
		'rust-std': {
			btn: document.getElementById('tab-rust-std'),
			panel: document.getElementById('panel-rust-std'),
			empty: document.getElementById('empty-rust-std'),
			frame: document.getElementById('frame-rust-std'),
			url: '/notices/rust-std.html',
			fileName: 'RUST_STANDARD_LIBRARY_NOTICES.html',
			loaded: false,
			available: false,
		},
		appimage: {
			btn: document.getElementById('tab-appimage'),
			panel: document.getElementById('panel-appimage'),
			empty: document.getElementById('empty-appimage'),
			pre: document.getElementById('content-appimage'),
			url: '/notices/appimage-system.txt',
			fileName: 'APPIMAGE_SYSTEM_NOTICES.txt',
			text: null,
			available: false,
		},
	};

	const tabOrder = ['third-party', 'rust-std', 'appimage'];
	let activeKey = 'third-party';

	if (themeSelect) {
		themeSelect.addEventListener('change', () => {
			root.dataset.theme = themeSelect.value || 'system';
		});
	}

	function renderFilteredText(tab) {
		if (!tab.pre) return;
		if (!tab.available) {
			tab.pre.hidden = true;
			if (tab.empty) {
				tab.empty.hidden = false;
				tab.empty.textContent = `${tab.fileName} is not bundled beside this build. Packaged installers carry it beside the application.`;
			}
			if (searchStatus) searchStatus.textContent = '';
			return;
		}
		if (tab.empty) tab.empty.hidden = true;
		tab.pre.hidden = false;
		const full = tab.text ?? '';
		const query = (searchInput?.value ?? '').trim().toLowerCase();
		if (!query) {
			tab.pre.textContent = full;
			if (searchStatus) searchStatus.textContent = '';
			return;
		}
		const lines = full.split('\n');
		const matched = lines.filter((line) => line.toLowerCase().includes(query));
		tab.pre.textContent = matched.join('\n');
		if (searchStatus) {
			searchStatus.textContent =
				matched.length === 1
					? '1 matching line'
					: `${matched.length.toLocaleString()} matching lines`;
		}
	}

	async function loadTab(key) {
		const tab = tabs[key];
		if (!tab) return;
		if (tab.frame) {
			if (!tab.available) {
				tab.frame.hidden = true;
				if (tab.empty) {
					tab.empty.hidden = false;
					tab.empty.textContent = `${tab.fileName} is not bundled beside this build. Packaged installers carry it beside the application.`;
				}
				return;
			}
			if (tab.empty) tab.empty.hidden = true;
			tab.frame.hidden = false;
			if (!tab.loaded) {
				tab.loaded = true;
				tab.frame.src = tab.url;
			}
			return;
		}
		if (!tab.available) {
			renderFilteredText(tab);
			return;
		}
		if (tab.text === null) {
			if (tab.pre) tab.pre.textContent = 'Loading…';
			try {
				const res = await fetch(tab.url);
				if (!res.ok) {
					tab.available = false;
					renderFilteredText(tab);
					return;
				}
				tab.text = await res.text();
			} catch {
				tab.available = false;
				renderFilteredText(tab);
				return;
			}
		}
		renderFilteredText(tab);
	}

	function selectTab(key) {
		activeKey = key;
		for (const each of tabOrder) {
			const tab = tabs[each];
			const selected = each === key;
			if (tab.btn) {
				tab.btn.setAttribute('aria-selected', selected ? 'true' : 'false');
				tab.btn.tabIndex = selected ? 0 : -1;
			}
			if (tab.panel) tab.panel.hidden = !selected;
		}
		if (searchBar) searchBar.hidden = key === 'rust-std';
		void loadTab(key);
	}

	for (const key of tabOrder) {
		const btn = tabs[key].btn;
		if (!btn) continue;
		btn.addEventListener('click', () => selectTab(key));
		btn.addEventListener('keydown', (event) => {
			const visible = tabOrder.filter((k) => !tabs[k].btn?.hidden);
			const idx = visible.indexOf(key);
			if (idx < 0) return;
			let next = idx;
			if (event.key === 'ArrowRight') next = (idx + 1) % visible.length;
			else if (event.key === 'ArrowLeft') next = (idx - 1 + visible.length) % visible.length;
			else if (event.key === 'Home') next = 0;
			else if (event.key === 'End') next = visible.length - 1;
			else return;
			event.preventDefault();
			const targetKey = visible[next];
			selectTab(targetKey);
			tabs[targetKey].btn?.focus();
		});
	}

	if (searchInput) {
		searchInput.addEventListener('input', () => {
			const tab = tabs[activeKey];
			if (tab && !tab.frame) renderFilteredText(tab);
		});
	}

	async function init() {
		try {
			const res = await fetch('/meta.json');
			if (res.ok) {
				const meta = await res.json();
				const product = typeof meta.product === 'string' && meta.product ? meta.product : 'Loam';
				const version = typeof meta.version === 'string' && meta.version ? meta.version : '';
				if (heading) heading.textContent = version ? `${product} ${version}` : product;
				if (subtitle) subtitle.textContent = 'Third-party software notices and licences';
				const files = meta.files && typeof meta.files === 'object' ? meta.files : {};
				tabs['third-party'].available = Boolean(files.thirdParty);
				tabs['rust-std'].available = Boolean(files.rustStd);
				tabs.appimage.available = Boolean(files.appImage);
				if (tabs.appimage.btn) tabs.appimage.btn.hidden = !tabs.appimage.available;
			}
		} catch {
			// Leave defaults: each tab shows the honest fallback message.
		}
		selectTab('third-party');
	}

	void init();
})();
