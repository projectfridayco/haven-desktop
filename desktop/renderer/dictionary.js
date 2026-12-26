(() => {
  const api = window.havenDesktop;
  const el = id => document.getElementById('dictionary-' + id);
  const page = document.getElementById('archive-view');
  let context = null;
  let contextRequest = 0;
  let previewObserver;
  let request = 0;
  let signature = '';

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function fail(error) {
    el('status').textContent = error?.message || 'Could not load the Archive.';
  }
  function button(label, action) {
    const b = node('button', label, 'secondary-button');
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await action(); } catch (error) { fail(error); }
      finally { b.disabled = false; }
    });
    return b;
  }
  function folderRow(root) {
    const row = node('article', null, 'dictionary-folder-row');
    const info = node('div', null, 'dictionary-folder-info');    if (root.shared) {      info.append(node('strong', root.name), node('p', 'Shared catalogue · Not added on this computer', 'dictionary-muted'));      row.append(info);      return row;    }
    info.append(node('strong', root.name), node('p', root.path, 'dictionary-muted'));
    const phase = root.scan_phase;
    const total = root.scan_total;
    const count = root.scan_count || 0;
    let status = root.state;
    if (phase === 'counting') status = 'Counting media · ' + count.toLocaleString() + ' found';
    else if (phase === 'scanning' && total != null) status = count.toLocaleString() + ' / ' + total.toLocaleString() + ' scanned';
    else if (phase === 'complete' && total != null) status = count.toLocaleString() + ' / ' + total.toLocaleString() + ' scanned';
    else if (root.state === 'pending') status = 'Waiting to scan';
    info.append(node('p', status, 'dictionary-muted'));
    if (total != null && (phase === 'scanning' || phase === 'complete')) {
      const progress = node('progress');
      progress.max = Math.max(1, total);
      progress.value = total === 0 && phase === 'complete' ? 1 : Math.min(count, progress.max);
      progress.setAttribute('aria-label', 'Scan progress for ' + root.name);
      info.append(progress);
    }
    if (root.error) info.append(node('p', root.error, 'dictionary-muted'));
    const actions = node('div', null, 'dictionary-folder-actions');    if (!root.cloud_drive_id) actions.append(button('Enable sync', async () => {      await api.dictionaryShareFolder(root.id);      await load();    }));    actions.append(button(root.enabled ? 'Pause' : 'Resume', async () => {
      await api.dictionaryToggleFolder(root.id, !root.enabled);
      await load();
    }));    row.append(info, actions);
    return row;
  }
  async function load() {
    if (context || page.hidden) return;
    const current = ++request;
    const result = await api.dictionaryFolders();
    if (current !== request || context || page.hidden) return;
    const next = JSON.stringify(result.roots);
    if (next !== signature) {
      el('folders').replaceChildren(...result.roots.map(folderRow));
      if (!result.roots.length) el('folders').append(node('p', 'Add a folder to start archiving.', 'dictionary-muted'));
      signature = next;
    }

    el('status').textContent = result.error || (result.roots.length + ' archived folders' +
      (result.scanning ? ' · Scanning in the background' : '') +
      (result.roots.some(r => r.state === 'unavailable') ? ' · Some folders are unavailable' : ''));
  }
  new MutationObserver(() => {
    if (!page.hidden && !context) void load().catch(fail);
  }).observe(page, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('haven:archive-context', async event => {
    previewObserver?.disconnect();
    context = event.detail;
    const current = ++contextRequest;
    ++request;
    document.getElementById('archive-context').hidden = false;
    document.getElementById('archive-browse').hidden = true;
    const results = document.getElementById('archive-context-results');
    const master = context.variant === 'master';
    document.getElementById('archive-context-title').textContent = master ? 'Uncompressed media' : 'Selected images';
    document.getElementById('archive-context-description').textContent = master
      ? 'Published full-resolution version from cloud storage.' : 'Only images in this confirmed selection are shown.';
    if (master) {
      results.replaceChildren(node('p', 'Loading the published master…'));
      try {
        const media = await api.previewUncompressedMedia(context.identity);
        if (current !== contextRequest) return;
        const preview = node(media.mimeType.startsWith('video/') ? 'video' : 'img');
        if (preview.tagName === 'VIDEO') preview.controls = true;
        else preview.alt = 'Published uncompressed media';
        preview.src = media.dataUrl;
        results.replaceChildren(preview);
      } catch (error) {
        if (current === contextRequest) results.replaceChildren(node('p', error.message || 'Could not load the published master.'));
      }
      return;
    }
    results.replaceChildren(node('p', 'Finding matching originals…'));
    try {
      const sources = await api.eventArchiveContext(context.type, context.identity);
      if (current !== contextRequest) return;
      results.replaceChildren();
      if (!sources.length) results.append(node('p', 'No source fingerprints are available for this workflow yet.'));
      const selection = context;
      const pending = [];
      let active = 0;
      function pump() {
        while (active < 2 && pending.length && current === contextRequest) {
          const { source, preview } = pending.shift();
          active++;
          void api.previewEventSource(selection.type, selection.identity, source.hash).then(url => {
            if (current !== contextRequest) return;
            const image = node('img');
            image.alt = source.filename;
            image.src = url;
            preview.replaceChildren(image);
          }).catch(() => {
            if (current === contextRequest) preview.replaceChildren(node('p', 'Preview unavailable.'));
          }).finally(() => { active--; pump(); });
        }
      }
      previewObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          previewObserver.unobserve(entry.target);
          pending.push({ source: entry.target._source, preview: entry.target });
        }
        pump();
      }, { rootMargin: '200px' });
      for (const source of sources) {
        const card = node('article', null, 'dictionary-card');
        const preview = node('div', null, 'dictionary-preview selected-source-preview');
        if (source.locations.length) {
          preview.append(node('p', 'Loading preview…'));
          preview._source = source;
          previewObserver.observe(preview);
        } else preview.append(node('p', 'Connect the source drive to preview.'));
        card.append(preview, node('strong', source.filename));
        results.append(card);
      }
    } catch (error) {
      if (current === contextRequest) results.replaceChildren(node('p', error.message || 'Could not find the original.'));
    }
  });
  document.getElementById('archive-context-close').addEventListener('click', () => {
    previewObserver?.disconnect();
    context = null;
    ++contextRequest;
    document.getElementById('archive-context').hidden = true;
    document.getElementById('archive-browse').hidden = false;
    void load().catch(fail);
  });
  el('add').addEventListener('click', async () => {
    try { await api.dictionaryAddFolder(); await load(); } catch (error) { fail(error); }
  });
  el('scan').addEventListener('click', async () => {
    try { await api.dictionaryScan(); await load(); } catch (error) { fail(error); }
  });
  setInterval(() => { if (!page.hidden) void load().catch(fail); }, 2000);
})();
