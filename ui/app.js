(async () => {
  await Kit.init();

  const h = Kit.h;
  const inputEl = document.getElementById('input');
  const resultEl = document.getElementById('result');
  const errorsEl = document.getElementById('errors');
  const parseBtn = document.getElementById('parseBtn');
  const searchInputEl = document.getElementById('searchInput');
  const searchResultEl = document.getElementById('searchResult');
  const searchBtn = document.getElementById('searchBtn');
  let accountApi = null;
  const summaryEl = h('div', { class: 'summary-bar kit-hidden' });

  /** 解析结果与选择状态 */
  let items = [];
  const selected = new Map();

  const keyOf = (item, track) => {
    const scope = item.kind === 'track' ? 'track' : (item.id || item.name || 'list');
    return `${scope}:${track.id}`;
  };

  function durationText(seconds) {
    return Kit.formatDuration(seconds || 0);
  }

  function coverEl(src, alt) {
    return src
      ? h('img', { class: 'cover', src, alt: alt || '', referrerpolicy: 'no-referrer', loading: 'lazy' })
      : h('div', { class: 'cover cover-empty' }, '♪');
  }

  function updateSummary() {
    const count = selected.size;
    Kit.clear(summaryEl);
    if (!count) {
      summaryEl.classList.add('kit-hidden');
      return;
    }
    summaryEl.classList.remove('kit-hidden');
    summaryEl.append(
      h('span', { class: 'summary-text' }, `已选 ${count} 首`),
      h('button', {
        class: 'kit-btn sm ghost',
        onClick: () => { selected.clear(); render(); }
      }, '取消全选'),
      h('span', { class: 'kit-grow' }),
      h('button', { class: 'kit-btn primary', onClick: () => startDownload() }, `下载选中的 ${count} 首`)
    );
  }

  function syncCheckboxes() {
    for (const box of document.querySelectorAll('[data-track-key]')) {
      box.checked = selected.has(box.dataset.trackKey);
    }
  }

  function render() {
    Kit.clear(resultEl);
    if (!items.length) {
      updateSummary();
      return;
    }
    items.forEach((item, index) => {
      if (item.kind === 'playlist' || item.kind === 'album') resultEl.append(playlistCard(item, index));
      else resultEl.append(trackCard(item, index));
    });
    syncCheckboxes();
    updateSummary();
  }

  function trackRow(item, track, playlistName) {
    const key = keyOf(item, track);
    const box = h('input', {
      type: 'checkbox',
      dataset: { trackKey: key },
      onChange: () => {
        if (box.checked) {
          selected.set(key, { id: track.id, name: track.name, artist: track.artist, cover: track.cover, playlist: playlistName });
        } else {
          selected.delete(key);
        }
        updateSummary();
      }
    });
    box.checked = selected.has(key);
    return h('li', { class: 'track-row' },
      h('label', { class: 'track-main' },
        box,
        h('span', { class: 'track-index' }, String(track.index).padStart(2, '0')),
        h('span', { class: 'track-text' },
          h('span', { class: 'track-name', title: track.name }, track.name),
          h('span', { class: 'track-artist', title: track.artist }, track.artist || '未知歌手')),
        track.duration ? h('span', { class: 'track-duration kit-muted' }, durationText(track.duration)) : null));
  }

  function trackCard(item) {
    const track = { ...item, index: 1 };
    return h('div', { class: 'result-card track-card' },
      coverEl(item.cover, item.name),
      h('div', { class: 'card-main' },
        h('div', { class: 'card-title', title: item.name }, item.name),
        h('div', { class: 'card-meta' }, [item.artist, item.album, item.duration ? durationText(item.duration) : ''].filter(Boolean).join(' · ')),
        h('div', { class: 'card-actions' },
          h('label', { class: 'inline-check' },
            (() => {
              const key = keyOf(item, track);
              const box = h('input', {
                type: 'checkbox',
                dataset: { trackKey: key },
                onChange: () => {
                  if (box.checked) selected.set(key, { id: track.id, name: track.name, artist: track.artist, cover: track.cover });
                  else selected.delete(key);
                  updateSummary();
                }
              });
              box.checked = selected.has(key);
              return box;
            })(),
            '单曲'))));
  }

  function playlistCard(item) {
    const keys = item.tracks.map((t) => keyOf(item, t));
    const allSelected = keys.length > 0 && keys.every((k) => selected.has(k));
    const headBox = h('input', {
      type: 'checkbox',
      onChange: () => {
        for (const t of item.tracks) {
          const key = keyOf(item, t);
          if (headBox.checked) selected.set(key, { id: t.id, name: t.name, artist: t.artist, cover: t.cover, playlist: item.name });
          else selected.delete(key);
        }
        render();
      }
    });
    headBox.checked = allSelected;

    const list = h('ul', { class: 'track-list' },
      item.tracks.map((t, i) => trackRow(item, { ...t, index: i + 1 }, item.name)));

    const missing = item.count && item.count > item.total
      ? `（页面只给出 ${item.total} 首，最多 ${item.count} 首）`
      : '';
    const kindText = item.kind === 'album' ? '专辑' : '歌单';
    const metaText = [item.artist, `${kindText} · ${item.total} 首${missing}`].filter(Boolean).join(' · ');

    return h('div', { class: 'result-card playlist-card' },
      h('div', { class: 'playlist-head' },
        coverEl(item.cover, item.name),
        h('div', { class: 'card-main' },
          h('div', { class: 'card-title', title: item.name }, item.name),
          h('div', { class: 'card-meta' }, metaText)),
        h('label', { class: 'inline-check' }, headBox, '全选')),
      list);
  }

  function renderErrors(errors) {
    Kit.clear(errorsEl);
    if (!errors || !errors.length) {
      errorsEl.classList.add('kit-hidden');
      return;
    }
    errorsEl.classList.remove('kit-hidden');
    errorsEl.append(
      h('div', { class: 'errors-title' }, `${errors.length} 条链接没解析出来`),
      ...errors.map((e) => h('div', { class: 'error-line' },
        h('span', { class: 'error-url kit-ellipsis', title: e.url }, e.url),
        h('span', { class: 'error-msg' }, e.message))));
  }

  async function parse() {
    const text = inputEl.value.trim();
    if (!text) {
      Kit.toast('先把汽水音乐的分享链接粘贴进来', 'warn');
      inputEl.focus();
      return;
    }
    await Kit.busy(parseBtn, async () => {
      const res = await Kit.invoke('qishui.parse', { text });
      items = res.items || [];
      selectAllOf(items);
      renderErrors(res.errors);
      render();
      if (!items.length) {
        Kit.toast('没有解析出可下载的歌曲，看看下面的原因', 'warn', 2600);
      } else {
        const total = selected.size;
        Kit.toast(`解析到 ${items.length} 个分享，共 ${total} 首`, 'ok', 2000);
      }
    }).catch(Kit.handleError);
  }

  async function startDownload() {
    const tracks = Array.from(selected.values());
    if (!tracks.length) {
      Kit.toast('先勾选要下载的歌曲', 'warn');
      return;
    }
    try {
      const res = await Kit.invoke('qishui.download', { tracks });
      if (!res.count && !res.dropped && res.skipped) {
        Kit.toast(`${res.skipped} 首都已经在下载目录里了，跳过不重复下载`, 'ok', 2600);
        return;
      }
      const parts = [];
      if (res.count) parts.push(res.skipped ? `已加入 ${res.count} 个任务，另 ${res.skipped} 首已有，跳过` : `已加入 ${res.count} 个下载任务`);
      else if (res.skipped) parts.push(`${res.skipped} 首已有，跳过`);
      if (res.dropped) parts.push(`另有 ${res.dropped} 首超过一次 ${res.limit || 1000} 首的上限，再点一次下载剩下的`);
      if (parts.length) Kit.toast(parts.join('；'), res.dropped ? 'warn' : 'ok', res.dropped ? 4200 : 2400);
      show('jobs');
    } catch (err) {
      Kit.handleError(err);
    }
  }

  // ---------------- 搜索 ----------------

  const TYPE_LABEL = { track: '歌曲', artist: '歌手', playlist: '歌单' };
  const TYPE_ORDER = ['track', 'artist', 'playlist'];

  function selectAllOf(list) {
    selected.clear();
    for (const item of list) {
      if (item.kind === 'playlist' || item.kind === 'album') {
        for (const t of item.tracks) {
          if (!t || !t.id) continue;
          selected.set(keyOf(item, t), { id: t.id, name: t.name, artist: t.artist, cover: t.cover, playlist: item.name });
        }
      } else {
        const t = { ...item, index: 1 };
        selected.set(keyOf(item, t), { id: item.id, name: item.name, artist: item.artist, cover: item.cover });
      }
    }
  }

  /** 把一条搜索结果打开成解析页里的可下载条目 */
  async function openSearchEntry(btn, entry) {
    await Kit.busy(btn, async () => {
      const res = await Kit.invoke('qishui.open', { type: entry.type, id: entry.id, ownerId: entry.ownerId || '' });
      if (!res || !res.id) throw new Error('这条搜索结果打不开，换一条试试');
      if (res.kind !== 'track' && !(Array.isArray(res.tracks) && res.tracks.length)) {
        throw new Error(`这个${TYPE_LABEL[entry.type] || '条目'}里没有可以下载的歌曲`);
      }
      items = [res];
      selectAllOf(items);
      renderErrors([]);
      render();
      show('parse');
      const total = selected.size;
      Kit.toast(`已打开「${res.name}」${total > 1 ? `，共 ${total} 首` : ''}`, 'ok', 2200);
    });
  }

  function searchRow(entry) {
    const btn = h('button', { class: 'search-item', type: 'button' },
      h('span', { class: 'search-item-name' }, entry.name || '未命名'),
      entry.subtitle ? h('span', { class: 'search-item-sub kit-muted' }, entry.subtitle) : null,
      h('span', { class: 'kit-grow' }),
      h('span', { class: 'search-item-open kit-muted' }, '打开 ›'));
    btn.addEventListener('click', () => { openSearchEntry(btn, entry); });
    return btn;
  }

  function renderSearch(res) {
    Kit.clear(searchResultEl);
    const groups = new Map();
    const add = (type, list) => {
      if (!list || !list.length) return;
      if (!groups.has(type)) groups.set(type, []);
      groups.get(type).push(...list);
    };
    add('track', (res.tracks || []).map((t) => ({
      type: 'track',
      id: t.id,
      name: t.name,
      subtitle: [t.artist, t.album].filter(Boolean).join(' · ')
    })));
    add('artist', (res.artists || []).map((a) => ({
      type: 'artist',
      id: a.id,
      name: a.name,
      subtitle: a.count ? `歌手 · ${a.count} 首` : '歌手'
    })));
    add('playlist', (res.playlists || []).map((p) => ({
      type: 'playlist',
      id: p.id,
      ownerId: p.ownerId || '',
      name: p.name,
      subtitle: p.count ? `歌单 · ${p.count} 首` : '歌单'
    })));

    if (!groups.size) {
      searchResultEl.append(h('div', { class: 'search-empty kit-muted' },
        `没搜到「${res.q}」相关的歌曲、歌手或歌单，换个关键词试试`));
      return;
    }

    for (const type of TYPE_ORDER) {
      const list = groups.get(type);
      if (!list || !list.length) continue;
      searchResultEl.append(h('div', { class: 'result-card search-group' },
        h('div', { class: 'search-group-head' },
          h('span', { class: `search-badge type-${type}` }, TYPE_LABEL[type]),
          h('span', { class: 'kit-muted' }, `${list.length} 条`)),
        h('div', { class: 'search-list' }, list.map(searchRow))));
    }
  }

  async function search() {
    const q = searchInputEl.value.trim();
    if (!q) {
      Kit.toast('先输入要搜的歌名、歌手或歌单', 'warn');
      searchInputEl.focus();
      return;
    }
    await Kit.busy(searchBtn, async () => {
      const res = await Kit.invoke('qishui.search', { q });
      renderSearch(res || { q, tracks: [], artists: [], playlists: [] });
    });
  }

  // ---------------- 事件 ----------------

  const show = Kit.tabs(document, (view) => {
    if (view === 'history') historyApi && historyApi.refresh().catch(() => {});
  });

  parseBtn.addEventListener('click', parse);
  document.getElementById('clearBtn').addEventListener('click', () => {
    inputEl.value = '';
    items = [];
    selected.clear();
    renderErrors([]);
    render();
    inputEl.focus();
  });
  document.getElementById('pasteBtn').addEventListener('click', async () => {
    try {
      const text = await Kit.invoke('kit:clipboard.read');
      if (!text) {
        Kit.toast('剪贴板里没有文字', 'warn');
        return;
      }
      inputEl.value = text;
      inputEl.focus();
    } catch (err) {
      Kit.handleError(err);
    }
  });
  inputEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      parse();
    }
  });

  searchBtn.addEventListener('click', search);
  searchInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      search();
    }
  });

  // ---------------- 界面部件 ----------------

  resultEl.parentNode.insertBefore(summaryEl, resultEl);

  await Kit.mountJobs(document.getElementById('jobs'));
  const historyApi = await Kit.mountHistory(document.getElementById('history'));
  await Kit.bindSettings(document.getElementById('view-settings'));
  accountApi = await Kit.mountAccountPicker(document.getElementById('account'));
  await Kit.mountTools(document.getElementById('tools'));

  // ---------------- 客户端登录状态（只做展示） ----------------

  const meEl = document.getElementById('me');
  async function showMe() {
    const s = await Kit.invoke('me');
    if (!s || !s.loggedIn) {
      meEl.textContent = '未登录客户端（下载不需要登录）';
      return;
    }
    const plan = s.membership && s.membership.active ? `会员：${s.membership.planName}` : '非会员';
    meEl.textContent = `客户端已登录：${s.user && s.user.displayName ? s.user.displayName : '当前用户'}（${plan}）`;
  }
  Kit.on('license', () => showMe().catch(() => {}));
  await showMe().catch(() => { meEl.textContent = '下载不需要登录客户端'; });

  window.__appReady = true;
})();
