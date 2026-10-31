// Market Research log viewer: page wiring and rendering. Parsing and summaries are in parse.js.
// Everything from a log is shown with textContent, never innerHTML.
(function(){
  'use strict';

  const P = globalThis.LogParse;
  const $ = (id) => document.getElementById(id);
  const ROW = 22;
  const BUCKETS = 120;
  const SVG = 'http://www.w3.org/2000/svg';
  const ACCEPT = /\.(jsonl|jsonl\.gz|log|json|txt|gz)$/i;
  const STACK = ['text', 'debug', 'info', 'warning', 'error', 'critical'];

  const S = {
    runs: [],          // { run, sum } sorted newest first
    failed: [],        // { name, error }
    current: null,     // index into runs, 'overview' or null
    filter: null,
    view: [],          // the lines of the current run that pass the filter
    active: null,      // the line shown in the detail pane
  };

  // ---------- small DOM helpers ----------

  function el(tag, cls, text){
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function svg(tag, attrs, text){
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = String(text);
    return e;
  }

  function table(target, head, rows, onRow){
    target.replaceChildren();
    const thead = el('thead'), tr = el('tr');
    for (const h of head){
      const th = el('th', h.num ? 'num' : '', h.label);
      tr.append(th);
    }
    thead.append(tr);
    const tbody = el('tbody');
    for (const r of rows){
      const row = el('tr', onRow ? 'click' : '');
      r.cells.forEach((c, k) => {
        const td = el('td', [head[k].num ? 'num' : '', head[k].wrap ? 'wrap' : ''].join(' ').trim());
        if (c instanceof Node) td.append(c); else td.textContent = c == null ? '' : String(c);
        row.append(td);
      });
      if (onRow) row.addEventListener('click', () => onRow(r));
      tbody.append(row);
    }
    if (!rows.length){
      const row = el('tr'), td = el('td', 'muted', 'none');
      td.colSpan = head.length;
      row.append(td);
      tbody.append(row);
    }
    target.append(thead, tbody);
  }

  const fmtInt = (n) => n == null ? '–' : Number(n).toLocaleString('en-GB');

  function exitBadge(sum){
    if (!sum.finished) return el('span', 'badge unfinished', 'no summary');
    if (sum.exitCode === 0) return el('span', 'badge ok', 'exit 0');
    if (sum.exitCode === 2) return el('span', 'badge partial', 'exit 2');
    return el('span', 'badge fail', `exit ${sum.exitCode == null ? '?' : sum.exitCode}`);
  }

  function exitClass(sum){
    if (!sum.finished || sum.exitCode == null) return 'ex-none';
    return sum.exitCode === 0 ? 'ex-0' : sum.exitCode === 2 ? 'ex-2' : 'ex-1';
  }

  // ---------- loading ----------

  async function readFile(file){
    const bytes = new Uint8Array(await file.arrayBuffer());
    const gz = bytes.length > 1 && bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (!gz) return new TextDecoder('utf-8').decode(bytes);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }

  function wanted(path){
    const base = path.split('/').pop();
    return ACCEPT.test(base) && !base.startsWith('.');
  }

  async function load(files){
    const list = files.filter((f) => wanted(f.path));
    if (!list.length){
      $('runCount').textContent = 'No log files found there (.jsonl, .jsonl.gz, .log)';
      return;
    }
    $('runCount').textContent = `Reading ${list.length} file(s)…`;
    const byPath = new Map(S.runs.map((r) => [r.run.path, r]));
    for (const f of list){
      try {
        const run = P.parseText(await readFile(f.file), f.path);
        byPath.set(run.path, { run, sum: P.summarize(run) });
        S.failed = S.failed.filter((x) => x.name !== f.path);
      } catch (e){
        S.failed.push({ name: f.path, error: e && e.message ? e.message : String(e) });
      }
    }
    S.runs = [...byPath.values()].sort((a, b) => (b.run.started || 0) - (a.run.started || 0) || a.run.path.localeCompare(b.run.path));
    renderSide();
    if (S.runs.length === 1) openRun(0);
    else if (S.runs.length) openOverview();
  }

  function fromInput(input){
    return [...input.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
  }

  async function walk(entry, prefix, out){
    if (entry.isFile){
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: prefix + entry.name });
    } else if (entry.isDirectory){
      const reader = entry.createReader();
      for (;;){
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, prefix + entry.name + '/', out);
      }
    }
  }

  // ---------- side bar ----------

  function renderSide(){
    const list = $('runList');
    list.replaceChildren();
    const warn = S.runs.reduce((n, r) => n + r.sum.levels.warning, 0);
    const err = S.runs.reduce((n, r) => n + r.sum.levels.error + r.sum.levels.critical, 0);
    $('runCount').textContent = S.runs.length
      ? `${S.runs.length} run(s) · ${fmtInt(warn)} warnings · ${fmtInt(err)} errors`
      : 'No logs open';
    $('overviewBtn').hidden = S.runs.length < 2;
    $('overviewBtn').classList.toggle('active', S.current === 'overview');
    let day = null;
    S.runs.forEach((r, k) => {
      const d = r.run.started != null ? P.fmtTime(r.run.started).slice(0, 10) : 'unknown time';
      if (d !== day){ day = d; list.append(el('div', 'day', d)); }
      const b = el('button', 'run-item' + (S.current === k ? ' active' : ''));
      b.type = 'button';
      b.title = r.run.path;
      b.append(el('div', 'cmd', r.run.command));
      const meta = el('div', 'meta');
      meta.append(el('span', '', r.run.started != null ? P.fmtTime(r.run.started).slice(11) : r.run.name));
      meta.append(el('span', '', P.fmtDuration(r.sum.durationMs)));
      meta.append(exitBadge(r.sum));
      if (r.sum.levels.warning) meta.append(el('span', 'badge warning', `${r.sum.levels.warning} warn`));
      const e = r.sum.levels.error + r.sum.levels.critical;
      if (e) meta.append(el('span', 'badge error', `${e} err`));
      b.append(meta);
      b.addEventListener('click', () => openRun(k));
      list.append(b);
    });
    for (const f of S.failed){
      const d = el('div', 'run-item');
      d.append(el('div', 'cmd t-error', 'Could not read'), el('div', 'meta', `${f.name}: ${f.error}`));
      list.append(d);
    }
  }

  function show(which){
    $('empty').hidden = which !== 'empty';
    $('overview').hidden = which !== 'overview';
    $('runView').hidden = which !== 'run';
    if (which !== 'run') closeDetail();
  }

  // ---------- all runs ----------

  function openOverview(){
    S.current = 'overview';
    renderSide();
    show('overview');
    const runs = [...S.runs].reverse(); // oldest first, left to right
    drawRunsChart($('ovChart'), runs);
    const hostNames = [...new Set(runs.flatMap((r) => Object.keys((r.sum.summary && r.sum.summary.requests) || {})))].sort();
    const head = [
      { label: 'started (UTC)' }, { label: 'command' }, { label: 'duration', num: true }, { label: 'exit' },
      ...hostNames.map((h) => ({ label: `req ${h}`, num: true })),
      { label: 'new records', num: true }, { label: 'decks added', num: true }, { label: 'slices', num: true },
      { label: 'warnings', num: true }, { label: 'errors', num: true }, { label: 'tripped' },
    ];
    const rows = S.runs.map((r, k) => {
      const s = r.sum.summary || {};
      return {
        k,
        cells: [
          r.run.started != null ? P.fmtTime(r.run.started) : r.run.name, r.run.command,
          P.fmtDuration(r.sum.durationMs), exitBadge(r.sum),
          ...hostNames.map((h) => fmtInt(s.requests ? s.requests[h] : null)),
          fmtInt(s.new_records), fmtInt(s.decks_added), fmtInt(s.slices_published),
          fmtInt(r.sum.levels.warning), fmtInt(r.sum.levels.error + r.sum.levels.critical),
          Array.isArray(s.tripped) ? s.tripped.join(', ') : '',
        ],
      };
    });
    table($('ovTable'), head, rows, (r) => openRun(r.k));
  }

  function drawRunsChart(target, runs){
    target.replaceChildren();
    const W = 1000, H = 180, L = 60, B = 24, T = 10;
    const max = Math.max(1, ...runs.map((r) => r.sum.durationMs || 0));
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Duration of each run' });
    for (let k = 0; k <= 4; k++){
      const y = T + (H - T - B) * (1 - k / 4);
      s.append(svg('line', { x1: L, x2: W, y1: y, y2: y, class: 'gridline' }));
      s.append(svg('text', { x: L - 6, y: y + 4, 'text-anchor': 'end', class: 'axis' }, P.fmtDuration(max * k / 4)));
    }
    const bw = (W - L) / Math.max(1, runs.length);
    runs.forEach((r, k) => {
      const h = (H - T - B) * (r.sum.durationMs || 0) / max;
      const x = L + k * bw;
      const rect = svg('rect', { x: x + bw * 0.15, width: Math.max(1, bw * 0.7), y: H - B - h, height: Math.max(1, h), class: exitClass(r.sum) });
      rect.append(svg('title', {}, `${r.run.command} ${P.fmtTime(r.run.started)}\n${P.fmtDuration(r.sum.durationMs)}`));
      const hit = svg('rect', { x, width: bw, y: T, height: H - T - B, class: 'hit' });
      hit.append(svg('title', {}, `${r.run.command} ${P.fmtTime(r.run.started)} · ${P.fmtDuration(r.sum.durationMs)}`));
      hit.addEventListener('click', () => openRun(S.runs.indexOf(r)));
      s.append(rect, hit);
      if (runs.length <= 16 || k % Math.ceil(runs.length / 16) === 0){
        s.append(svg('text', { x: x + bw / 2, y: H - 8, 'text-anchor': 'middle', class: 'axis' },
          r.run.started != null ? P.fmtTime(r.run.started).slice(5, 16) : '?'));
      }
    });
    target.append(s);
  }

  // ---------- one run ----------

  function freshFilter(){
    return { levels: new Set(P.LEVELS), events: new Set(), terms: [], from: null, to: null };
  }

  function openRun(k){
    S.current = k;
    S.filter = freshFilter();
    $('search').value = '';
    renderSide();
    show('run');
    const { run, sum } = S.runs[k];
    $('runTitle').textContent = run.command;
    $('runSub').textContent = [run.path, sum.runLogKey, run.started != null ? `started ${P.fmtTime(run.started)} UTC` : null]
      .filter(Boolean).join(' · ');
    renderStats(run, sum);
    renderHosts(sum);
    renderGaps(sum);
    renderEvents();
    renderLevels();
    applyFilter();
    $('logList').scrollTop = 0;
  }

  function renderStats(run, sum){
    const s = sum.summary || {};
    const items = [
      ['Duration', P.fmtDuration(s.duration_s != null ? s.duration_s * 1000 : sum.durationMs)],
      ['Exit', sum.finished ? (sum.exitCode == null ? '?' : sum.exitCode) : 'no summary',
        !sum.finished ? 'error' : sum.exitCode === 0 ? 'ok' : sum.exitCode === 2 ? 'warning' : 'error'],
      ['Lines', fmtInt(run.lines.length)],
      ['Warnings', fmtInt(sum.levels.warning), sum.levels.warning ? 'warning' : ''],
      ['Errors', fmtInt(sum.levels.error + sum.levels.critical), sum.levels.error + sum.levels.critical ? 'error' : ''],
      ['New records', fmtInt(s.new_records)],
      ['Decks added', fmtInt(s.decks_added)],
      ['Slices published', fmtInt(s.slices_published)],
    ];
    if (Array.isArray(s.tripped) && s.tripped.length) items.push(['Tripped', s.tripped.join(', '), 'error']);
    if (sum.phases.length) items.push(['Backfill phases', sum.phases.map((p) => p.phase).join(', ')]);
    const box = $('stats');
    box.replaceChildren();
    for (const [k, v, cls] of items){
      const d = el('div', 'stat');
      d.append(el('div', 'k', k), el('div', 'v' + (cls ? ' ' + cls : ''), v));
      box.append(d);
    }
  }

  function renderHosts(sum){
    const s = sum.summary || {};
    const req = s.requests || {}, nm = s.not_modified || {};
    const issues = new Map(sum.hosts.map((h) => [h.host, h]));
    const names = [...new Set([...Object.keys(req), ...Object.keys(nm), ...issues.keys()])].sort();
    const rows = names.map((h) => {
      const i = issues.get(h);
      const st = i ? Object.entries(i.statuses).map(([c, n]) => `${c}×${n}`).join(' ') : '';
      return { host: h, cells: [h, fmtInt(req[h]), fmtInt(nm[h]), fmtInt(i ? i.warnings : 0), fmtInt(i ? i.errors : 0), st] };
    });
    table($('hostTable'), [
      { label: 'host' }, { label: 'requests', num: true }, { label: '304', num: true },
      { label: 'warnings', num: true }, { label: 'errors', num: true }, { label: 'retry statuses' },
    ], rows, (r) => { setSearch(`host_group=${r.host}`); });
  }

  function renderGaps(sum){
    table($('gapTable'), [{ label: 'pause', num: true }, { label: 'last line before' }, { label: 'first line after' }, { label: 'line', num: true }],
      sum.gaps.map((g) => ({ line: g.after, cells: [P.fmtDuration(g.ms), g.before.event, g.after.event, g.after.i] })),
      (r) => jumpTo(r.line));
  }

  function renderEvents(){
    const { sum } = S.runs[S.current];
    const box = $('eventTable');
    box.replaceChildren();
    for (const e of sum.events){
      const b = el('button', 'ev' + (S.filter.events.has(e.event) ? ' on' : ''));
      b.type = 'button';
      b.title = `${e.event}: ${e.count} line(s), ${P.fmtTime(e.first, true)} – ${P.fmtTime(e.last, true)}`;
      b.append(el('span', 'dot lv-' + e.level), el('span', '', e.event), el('span', 'n', fmtInt(e.count)));
      b.addEventListener('click', () => {
        if (S.filter.events.has(e.event)) S.filter.events.delete(e.event); else S.filter.events.add(e.event);
        renderEvents();
        applyFilter();
      });
      box.append(b);
    }
  }

  function renderLevels(){
    const { sum } = S.runs[S.current];
    const box = $('levelBtns');
    box.replaceChildren();
    for (const l of P.LEVELS){
      if (!sum.levels[l]) continue;
      const b = el('button', 'lvl' + (S.filter.levels.has(l) ? ' on' : ''));
      b.type = 'button';
      b.title = 'Click to toggle, double-click to show only this level';
      b.append(el('span', 'dot lv-' + l), el('span', '', `${l} ${fmtInt(sum.levels[l])}`));
      b.addEventListener('click', () => {
        if (S.filter.levels.has(l)) S.filter.levels.delete(l); else S.filter.levels.add(l);
        renderLevels();
        applyFilter();
      });
      b.addEventListener('dblclick', () => {
        S.filter.levels = new Set([l]);
        renderLevels();
        applyFilter();
      });
      box.append(b);
    }
  }

  function renderChips(){
    const box = $('chips');
    box.replaceChildren();
    const add = (text, drop) => {
      const c = el('button', 'chip', text);
      c.type = 'button';
      c.title = 'Remove this filter';
      c.addEventListener('click', drop);
      box.append(c);
    };
    if (S.filter.from != null){
      add(`${P.fmtTime(S.filter.from, true)} – ${P.fmtTime(S.filter.to, true)}`, () => { S.filter.from = S.filter.to = null; applyFilter(); });
    }
    for (const e of S.filter.events){
      add(e, () => { S.filter.events.delete(e); renderEvents(); applyFilter(); });
    }
  }

  function setSearch(q){
    $('search').value = q;
    S.filter.terms = P.parseQuery(q);
    applyFilter();
  }

  function applyFilter(){
    const { run } = S.runs[S.current];
    S.view = run.lines.filter((l) => P.matches(l, S.filter));
    $('shown').textContent = `${fmtInt(S.view.length)} of ${fmtInt(run.lines.length)} lines`;
    $('logSpacer').style.height = `${S.view.length * ROW}px`;
    renderChips();
    drawTimeline();
    renderRows();
  }

  // ---------- timeline ----------

  function drawTimeline(){
    const { run, sum } = S.runs[S.current];
    const target = $('timeline');
    target.replaceChildren();
    if (sum.first == null){ target.append(el('div', 'muted', 'No timed lines.')); return; }
    const from = S.filter.from != null ? S.filter.from : sum.first;
    const to = S.filter.to != null ? S.filter.to : Math.max(sum.last, sum.first + 1000);
    // Bars count what the level, event and search filters let through, over the zoomed window.
    const f = { ...S.filter, from: null, to: null };
    const lines = run.lines.filter((l) => P.matches(l, f));
    const bs = P.buckets(lines, from, to, BUCKETS);
    const W = 1000, H = 150, L = 44, B = 22, T = 8;
    const max = Math.max(1, ...bs.map((b) => b.total));
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Log lines over time' });
    for (let k = 0; k <= 2; k++){
      const y = T + (H - T - B) * (1 - k / 2);
      s.append(svg('line', { x1: L, x2: W, y1: y, y2: y, class: 'gridline' }));
      s.append(svg('text', { x: L - 6, y: y + 4, 'text-anchor': 'end', class: 'axis' }, Math.round(max * k / 2)));
    }
    const bw = (W - L) / BUCKETS;
    const xOf = (t) => L + (t - from) / (to - from) * (W - L);
    bs.forEach((b, k) => {
      let y = H - B;
      for (const l of STACK){
        const n = b.levels[l];
        if (!n) continue;
        const h = (H - T - B) * n / max;
        y -= h;
        s.append(svg('rect', { x: L + k * bw + 0.5, width: Math.max(0.5, bw - 1), y, height: h, class: 'lv-' + l }));
      }
      if (b.total){
        const hit = svg('rect', { x: L + k * bw, width: bw, y: T, height: H - T - B, class: 'hit' });
        const parts = STACK.filter((l) => b.levels[l]).map((l) => `${l} ${b.levels[l]}`).join(', ');
        hit.append(svg('title', {}, `${P.fmtTime(b.from, true)} – ${P.fmtTime(b.to, true)}\n${b.total} lines: ${parts}`));
        s.append(hit);
      }
    });
    for (const p of sum.phases){
      if (p.ts == null || p.ts < from || p.ts > to) continue;
      const x = xOf(p.ts);
      s.append(svg('line', { x1: x, x2: x, y1: T, y2: H - B, class: 'phase' }));
      s.append(svg('text', { x: x + 3, y: T + 10, class: 'phase-label' }, `phase ${p.phase}`));
    }
    for (let k = 0; k <= 5; k++){
      const t = from + (to - from) * k / 5;
      s.append(svg('text', { x: L + (W - L) * k / 5, y: H - 6, 'text-anchor': k === 0 ? 'start' : k === 5 ? 'end' : 'middle', class: 'axis' }, P.fmtTime(t, true).slice(0, 8)));
    }
    const sel = svg('rect', { x: 0, y: T, width: 0, height: H - T - B, class: 'sel' });
    s.append(sel);
    target.append(s);

    // Drag across the chart to zoom in; a click without dragging leaves it as it is.
    let start = null;
    const tAt = (ev) => {
      const r = s.getBoundingClientRect();
      const x = (ev.clientX - r.left) / r.width * W;
      return { x: Math.min(W, Math.max(L, x)), t: from + (Math.min(W, Math.max(L, x)) - L) / (W - L) * (to - from) };
    };
    s.addEventListener('pointerdown', (ev) => { start = tAt(ev); s.setPointerCapture(ev.pointerId); });
    s.addEventListener('pointermove', (ev) => {
      if (!start) return;
      const cur = tAt(ev);
      sel.setAttribute('x', Math.min(start.x, cur.x));
      sel.setAttribute('width', Math.abs(cur.x - start.x));
    });
    s.addEventListener('pointerup', (ev) => {
      if (!start) return;
      const cur = tAt(ev);
      const a = start;
      start = null;
      if (Math.abs(cur.x - a.x) < 4){ sel.setAttribute('width', 0); return; }
      S.filter.from = Math.floor(Math.min(a.t, cur.t));
      S.filter.to = Math.ceil(Math.max(a.t, cur.t));
      applyFilter();
    });
  }

  // ---------- log lines (only the visible rows are in the DOM) ----------

  function renderRows(){
    const list = $('logList'), box = $('logRows');
    const { sum } = S.runs[S.current];
    const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 10);
    const last = Math.min(S.view.length, first + Math.ceil(list.clientHeight / ROW) + 20);
    box.style.top = `${first * ROW}px`;
    box.replaceChildren();
    for (let k = first; k < last; k++){
      const l = S.view[k];
      const r = el('div', `row l-${l.level}` + (l === S.active ? ' active' : ''));
      r.append(
        el('span', 'ln', l.i),
        el('span', '', P.fmtTime(l.ts, true)),
        el('span', 'rel', l.ts != null && sum.first != null ? '+' + P.fmtDuration(l.ts - sum.first) : ''),
        el('span', `lvtag t-${l.level}`, l.level),
        el('span', 'ev-name', l.event),
        el('span', 'fields', l.json ? P.fieldText(l.fields) : l.raw),
      );
      r.title = l.json ? P.fieldText(l.fields, 2000) : l.raw;
      r.addEventListener('click', () => openDetail(l));
      box.append(r);
    }
  }

  function scrollToLine(l){
    const k = S.view.indexOf(l);
    if (k < 0) return;
    const list = $('logList');
    const top = k * ROW;
    if (top < list.scrollTop || top + ROW > list.scrollTop + list.clientHeight){
      list.scrollTop = Math.max(0, top - list.clientHeight / 3);
    }
    renderRows();
  }

  function jumpTo(line){
    if (!S.view.includes(line)){
      S.filter = freshFilter();
      $('search').value = '';
      renderEvents();
      renderLevels();
      applyFilter();
    }
    openDetail(line);
    $('logList').scrollIntoView({ block: 'nearest' });
  }

  function openDetail(l){
    S.active = l;
    $('detail').hidden = false;
    $('detailTitle').textContent = `${l.event} · line ${l.i}`;
    $('detailNav').textContent = [l.level, l.ts != null ? P.fmtTime(l.ts) + 'Z' : null, '↑/↓ to move, Esc to close']
      .filter(Boolean).join(' · ');
    let body = l.raw;
    if (l.json){
      try { body = JSON.stringify(JSON.parse(l.raw), null, 2); } catch { body = l.raw; }
    }
    $('detailBody').textContent = body;
    scrollToLine(l);
  }

  function closeDetail(){
    S.active = null;
    $('detail').hidden = true;
    if (typeof S.current === 'number') renderRows();
  }

  function move(step){
    if (!S.view.length) return;
    const k = S.active ? S.view.indexOf(S.active) : -1;
    const next = S.view[Math.min(S.view.length - 1, Math.max(0, k < 0 ? 0 : k + step))];
    openDetail(next);
  }

  // ---------- theme ----------

  function storedTheme(){
    try { return localStorage.getItem('mr-log-viewer-theme'); } catch { return null; }
  }

  function setTheme(t){
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('mr-log-viewer-theme', t); } catch { /* private window: not kept */ }
  }

  // ---------- wiring ----------

  const saved = storedTheme();
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  $('themeBtn').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme
      || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    setTheme(cur === 'dark' ? 'light' : 'dark');
  });

  $('pickFolder').addEventListener('change', (e) => { load(fromInput(e.target)); e.target.value = ''; });
  $('pickFiles').addEventListener('change', (e) => { load(fromInput(e.target)); e.target.value = ''; });
  $('overviewBtn').addEventListener('click', openOverview);
  $('detailClose').addEventListener('click', closeDetail);
  $('logList').addEventListener('scroll', () => requestAnimationFrame(renderRows));
  window.addEventListener('resize', () => { if (typeof S.current === 'number') renderRows(); });

  let timer = null;
  $('search').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => { S.filter.terms = P.parseQuery(e.target.value); applyFilter(); }, 150);
  });

  document.addEventListener('keydown', (e) => {
    if (typeof S.current !== 'number' || e.target === $('search')) return;
    if (e.key === 'Escape' && S.active){ closeDetail(); e.preventDefault(); }
    else if (e.key === 'ArrowDown' && S.active){ move(1); e.preventDefault(); }
    else if (e.key === 'ArrowUp' && S.active){ move(-1); e.preventDefault(); }
  });

  let depth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); depth += 1; $('drop').hidden = false; });
  document.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) $('drop').hidden = true; });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    $('drop').hidden = true;
    const items = [...(e.dataTransfer.items || [])];
    const out = [];
    const entries = items.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (entries.length){
      for (const en of entries) await walk(en, '', out);
    } else {
      for (const file of e.dataTransfer.files) out.push({ file, path: file.name });
    }
    load(out);
  });

  show('empty');
})();
