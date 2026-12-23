/* Giao diện của app chat.
   File này vẽ màn hình và nối các nút bấm. Việc lưu trữ nằm ở store.js, việc đọc file đính kèm nằm ở files.js,
   trí nhớ giữa các cuộc trò chuyện nằm ở memory.js, việc tóm gọn cuộc trò chuyện dài nằm ở compact.js,
   việc gọi Claude nằm ở claude.js. */
(function () {
  'use strict';

  // Số phiên bản. Sửa app thì tăng số này và tăng cả CACHE trong sw.js cho khớp.
  const BUILD = '4';

  const Store = window.Store;
  const Claude = window.Claude;
  const Files = window.Files;
  const Memory = window.Memory;
  const Compact = window.Compact;
  const $ = (id) => document.getElementById(id);
  const isTouch = () => matchMedia('(pointer: coarse)').matches;

  const escapeHtml = (s) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  // ---------- Hiển thị Markdown ----------
  // Claude trả lời bằng Markdown (**đậm**, danh sách, khối code...).
  // Mọi chữ đều được "làm sạch" (escapeHtml) trước khi thêm thẻ HTML,
  // nên nội dung câu trả lời không thể chèn mã độc vào trang để lấy key.

  function renderInline(text) {
    const codes = [];
    // Cất các đoạn `code` đi trước, để dấu * bên trong không bị hiểu là chữ đậm.
    let s = text.replace(/`([^`\n]+)`/g, (_, code) => {
      codes.push('<code>' + escapeHtml(code) + '</code>');
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    s = escapeHtml(s);
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  }

  const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line);
  const isTableDivider = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
  const tableCells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

  function renderBlocks(text) {
    const lines = text.split('\n');
    const out = [];
    let para = [];
    let list = null; // { tag: 'ul' | 'ol', items: [] }

    const flushPara = () => {
      if (para.length) out.push('<p>' + para.map(renderInline).join('<br>') + '</p>');
      para = [];
    };
    const flushList = () => {
      if (list) out.push('<' + list.tag + '>' + list.items.map((i) => '<li>' + renderInline(i) + '</li>').join('') + '</' + list.tag + '>');
      list = null;
    };
    const flushAll = () => { flushPara(); flushList(); };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;

      if (!line.trim()) { flushAll(); continue; }

      if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {
        flushAll();
        // Tiêu đề trong câu trả lời bắt đầu từ h2, vì h1 là tên cuộc trò chuyện.
        const level = Math.min(m[1].length + 1, 5);
        out.push('<h' + level + '>' + renderInline(m[2]) + '</h' + level + '>');
        continue;
      }
      if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { flushAll(); out.push('<hr>'); continue; }

      if (/^\s*>/.test(line)) {
        flushAll();
        out.push('<blockquote>' + renderInline(line.replace(/^\s*>\s?/, '')) + '</blockquote>');
        continue;
      }

      if (isTableRow(line) && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        flushAll();
        const head = tableCells(line);
        const rows = [];
        i += 2;
        while (i < lines.length && isTableRow(lines[i])) { rows.push(tableCells(lines[i])); i++; }
        i--;
        out.push('<table><thead><tr>' + head.map((c) => '<th>' + renderInline(c) + '</th>').join('') + '</tr></thead><tbody>'
          + rows.map((r) => '<tr>' + r.map((c) => '<td>' + renderInline(c) + '</td>').join('') + '</tr>').join('')
          + '</tbody></table>');
        continue;
      }

      if ((m = /^\s*[-*+]\s+(.*)$/.exec(line))) {
        flushPara();
        if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
        list.items.push(m[1]);
        continue;
      }
      if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
        flushPara();
        if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
        list.items.push(m[1]);
        continue;
      }

      // Dòng thụt vào ngay sau một mục danh sách thì thuộc về mục đó.
      if (list && /^\s{2,}\S/.test(line)) {
        list.items[list.items.length - 1] += ' ' + line.trim();
        continue;
      }

      flushList();
      para.push(line);
    }
    flushAll();
    return out.join('');
  }

  function renderMarkdown(text) {
    // Tách các khối code ```...``` ra trước. Phần trong khối code giữ nguyên, không xử lý gì.
    const parts = text.split(/^```/m);
    let html = '';
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        html += renderBlocks(parts[i]);
      } else {
        const firstBreak = parts[i].indexOf('\n');
        const code = firstBreak === -1 ? '' : parts[i].slice(firstBreak + 1);
        html += '<pre><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>';
      }
    }
    return html;
  }

  // ---------- Trạng thái của app ----------

  const state = {
    model: Claude.loadCfg().model,
    conversations: [],
    conversationId: null, // null nghĩa là cuộc trò chuyện mới, chưa lưu
    history: [],          // mọi tin nhắn của cuộc trò chuyện đang mở
    compact: null,        // nếu cuộc trò chuyện đã dài: bản tóm tắt phần cũ { upto, summary, at, turns }. Xem compact.js
    sending: false,
    abort: null,
    web: Claude.loadCfg().web,
    // Các file đang chờ gửi. Mỗi cái: { id, name, status: 'busy' | 'ok' | 'bad', att, error }.
    pending: [],
    nextFileId: 1,
    compactNext: null,    // mã cuộc trò chuyện cần tóm gọn ở lượt hỏi tới (vì lượt trước bị đầy giữa chừng)
  };

  const fmtInt = new Intl.NumberFormat('vi-VN');

  function metaText(modelId, inputTokens, outputTokens, searches, recalls, noted) {
    const m = Claude.modelOf(modelId);
    // Máy chủ có thể trả lời bằng model dự phòng, khi đó hiện đúng mã nó báo về.
    const parts = [m ? m.name : String(modelId || '').replace(/^claude-/, '')];
    if (inputTokens != null && outputTokens != null) {
      parts.push(fmtInt.format(inputTokens) + ' token vào');
      parts.push(fmtInt.format(outputTokens) + ' token ra');
      if (searches) parts.push(searches + ' lượt tìm web');
      if (recalls) parts.push('xem lại lịch sử ' + recalls + ' lần');
      if (noted) parts.push('đã cập nhật ghi nhớ');
      const cost = Claude.cost(modelId, inputTokens, outputTokens, searches);
      // Ước tính theo giá niêm yết. Số thật thường thấp hơn nhờ bộ nhớ đệm.
      if (cost != null) parts.push(cost < 0.0001 ? 'dưới $0.0001' : 'tối đa khoảng $' + (cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)));
    }
    return parts.filter(Boolean).join(' · ');
  }

  // ---------- Danh sách cuộc trò chuyện ----------

  function renderConversations() {
    const nav = $('conversations');
    nav.textContent = '';
    if (!state.conversations.length) {
      const p = document.createElement('p');
      p.className = 'conv-empty muted';
      p.textContent = 'Chưa có cuộc trò chuyện nào.';
      nav.append(p);
      return;
    }
    for (const c of state.conversations) {
      const row = document.createElement('div');
      row.className = 'conv' + (c.id === state.conversationId ? ' active' : '');

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'conv-open';
      open.textContent = c.title;
      open.title = c.title;
      open.addEventListener('click', () => openConversation(c.id));

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'conv-delete';
      del.textContent = '×';
      del.setAttribute('aria-label', 'Xóa cuộc trò chuyện: ' + c.title);
      del.addEventListener('click', () => deleteConversation(c));

      row.append(open, del);
      nav.append(row);
    }
  }

  async function loadConversations() {
    state.conversations = await Store.listConversations();
    renderConversations();
  }

  async function openConversation(id) {
    if (state.sending) return;
    closeSidebar();
    const conversation = await Store.getConversation(id);
    if (!conversation) return loadConversations();

    leaveConversation(id);
    state.conversationId = id;
    state.history = await Store.getMessages(id);
    state.compact = conversation.compact || null;
    $('title').textContent = conversation.title;
    if (Claude.modelOf(conversation.model)) setModel(conversation.model);

    renderHistory();
    renderConversations();
    scrollToBottom(true);
  }

  // Vẽ lại mọi tin nhắn của cuộc trò chuyện đang mở.
  function renderHistory() {
    $('messages').textContent = '';
    for (const m of state.history) {
      const el = addMessage(m.role, m.content, m.attachments);
      if (m.role === 'assistant') {
        setSources(el, m.sources);
        setMeta(el, m.stopped ? 'Đã dừng' : metaText(m.model, m.inputTokens, m.outputTokens, m.searches, m.recalls, m.noted));
      }
      // Vạch ngăn: phía trên đã được tóm gọn, Claude chỉ còn đọc nguyên văn phần phía dưới.
      if (state.compact && m.id === state.compact.upto) {
        const divider = addMessage('notice', 'Phần phía trên đã được tóm gọn. Claude chỉ còn nhớ ý chính của phần đó.');
        divider.classList.add('divider');
      }
    }
  }

  async function deleteConversation(c) {
    if (state.sending) return;
    if (!confirm('Xóa cuộc trò chuyện "' + c.title + '"? Không khôi phục được.')) return;
    await Store.deleteConversation(c.id);
    if (state.conversationId === c.id) newChat();
    await loadConversations();
  }

  // Rời một cuộc trò chuyện thì nhờ phần trí nhớ tóm tắt nó (chạy ngầm), để cuộc trò chuyện khác biết nó nói về gì.
  function leaveConversation(nextId) {
    const previous = state.conversationId;
    if (previous != null && previous !== nextId) Memory.touch(previous);
  }

  function newChat() {
    if (state.sending) return;
    leaveConversation(null);
    state.conversationId = null;
    state.history = [];
    state.compact = null;
    $('title').textContent = 'Cuộc trò chuyện mới';
    showEmpty();
    renderConversations();
    closeSidebar();
    if (!isTouch()) $('input').focus();
  }

  // ---------- Thanh bên trên điện thoại ----------

  function openSidebar() { $('sidebar').classList.add('open'); $('scrim').hidden = false; }
  function closeSidebar() { $('sidebar').classList.remove('open'); $('scrim').hidden = true; }

  // ---------- Model ----------

  function setModel(id) {
    state.model = id;
    $('model').value = id;
    Claude.saveCfg({ model: id });
    const note = $('model-note');
    const m = Claude.modelOf(id);
    if (note && m) note.textContent = m.name + ': ' + m.note.toLowerCase() + '.';
  }

  // ---------- Tin nhắn ----------

  // Lời chào khi cuộc trò chuyện còn trống. Chưa có key thì mời nhập key.
  function showEmpty() {
    const box = $('messages');
    box.textContent = '';
    const empty = document.createElement('div');
    empty.id = 'empty';
    empty.className = 'empty';
    const h = document.createElement('h2');
    const p = document.createElement('p');
    p.className = 'muted';

    if (Claude.loadCfg().key) {
      h.textContent = 'Bạn muốn hỏi gì?';
      p.id = 'model-note';
      empty.append(h, p);
    } else {
      h.textContent = 'Cần API key để bắt đầu';
      p.textContent = 'App dùng API key của riêng bạn. Key chỉ lưu trong máy này.';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn primary';
      btn.textContent = 'Nhập API key';
      btn.addEventListener('click', openSettings);
      empty.append(h, p, btn);
    }
    box.append(empty);
    setModel(state.model);
  }

  // Ô nhỏ đại diện cho một file: ảnh thu nhỏ, hoặc ô chữ ghi loại file.
  function fileBadge(a) {
    if (a.kind === 'image' || a.kind === 'video') {
      const img = document.createElement('img');
      img.alt = '';
      img.src = 'data:image/jpeg;base64,' + (a.kind === 'image' ? a.data : a.frames[0].data);
      return img;
    }
    const icon = document.createElement('span');
    icon.className = 'chip-icon';
    icon.textContent = a.kind === 'pdf' ? 'PDF' : ((/\.([a-z0-9]{1,4})$/i.exec(a.name) || [, 'FILE'])[1]).toUpperCase();
    return icon;
  }

  function addMessage(role, text, attachments) {
    const empty = $('empty');
    if (empty) empty.remove();

    const el = document.createElement('div');
    el.className = 'msg ' + role;

    if (attachments && attachments.length) {
      const files = document.createElement('div');
      files.className = 'msg-files';
      for (const a of attachments) {
        if (a.kind === 'image') {
          const img = fileBadge(a);
          img.className = 'thumb';
          img.alt = 'Ảnh đính kèm: ' + a.name;
          files.append(img);
        } else {
          const chip = document.createElement('span');
          chip.className = 'chip';
          const name = document.createElement('span');
          name.className = 'chip-name';
          name.textContent = Files.label(a);
          chip.append(fileBadge(a), name);
          files.append(chip);
        }
      }
      el.append(files);
    }

    // Tin nhắn chỉ có file, không có chữ, thì không cần bong bóng chữ.
    if (text || role !== 'user') {
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      if (role === 'assistant') bubble.innerHTML = renderMarkdown(text);
      else bubble.textContent = text;
      el.append(bubble);
    }
    $('messages').append(el);
    return el;
  }

  // Danh sách các trang web Claude đã dùng để trả lời. Chỉ nhận địa chỉ http/https.
  function setSources(el, sources) {
    const list = (sources || []).filter((s) => /^https?:\/\//i.test(s.url));
    if (!list.length) return;
    const box = document.createElement('details');
    box.className = 'sources';
    const summary = document.createElement('summary');
    summary.textContent = 'Nguồn (' + list.length + ')';
    const ol = document.createElement('ol');
    for (const s of list) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = s.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = s.title || s.url;
      li.append(a);
      ol.append(li);
    }
    box.append(summary, ol);
    el.append(box);
  }

  function setMeta(el, text) {
    let meta = el.querySelector('.meta');
    if (!meta) { meta = document.createElement('div'); meta.className = 'meta'; el.append(meta); }
    meta.textContent = text;
  }

  // Dòng thông báo trong cuộc trò chuyện. Mặc định là báo lỗi (màu đỏ). kind = 'info' là tin báo bình thường.
  function addNotice(text, kind) {
    const el = addMessage('notice', text);
    if (kind) el.classList.add(kind);
    scrollToBottom(true);
  }

  function scrollToBottom(force) {
    const box = $('messages');
    // Chỉ tự cuộn khi người dùng đang ở gần cuối, để không giật màn hình lúc họ đang đọc lại phía trên.
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    if (force || nearBottom) box.scrollTop = box.scrollHeight;
  }

  // ---------- Gửi tin và nhận câu trả lời dần dần ----------

  function setSending(on) {
    state.sending = on;
    $('send').hidden = on;
    $('stop').hidden = !on;
    $('model').disabled = on;
    $('attach').disabled = on;
    $('web').disabled = on;
    if (on) closeAttachMenu();
  }

  // Dòng trạng thái có ba chấm nhảy: "Đang suy nghĩ…", "Đang tìm trên mạng: …".
  const statusHtml = (text) => '<span class="thinking"><span class="dots"><i></i><i></i><i></i></span>' + escapeHtml(text) + '</span>';

  async function send() {
    const input = $('input');
    const text = input.value.trim();
    if (state.sending) return;
    if (state.pending.some((p) => p.status === 'busy')) return;   // còn file đang đọc dở
    const pending = state.pending.filter((p) => p.status === 'ok');
    const attachments = pending.map((p) => p.att);
    if (!text && !attachments.length) return;
    if (!Claude.loadCfg().key) return openSettings();

    input.value = '';
    resizeInput();
    state.pending = [];
    renderPending();
    const userEl = addMessage('user', text, attachments);
    const el = addMessage('assistant', '');
    const bubble = el.querySelector('.bubble');
    bubble.innerHTML = statusHtml('Đang suy nghĩ…');
    scrollToBottom(true);

    setSending(true);
    state.abort = new AbortController();
    const model = state.model;
    const memoryOn = Claude.loadCfg().memory;
    const conversationId = state.conversationId;   // cuộc trò chuyện đang mở thì không cần tra lại

    let answer = '';
    let status = 'Đang suy nghĩ…';
    let timer = null;
    // Vẽ lại tối đa khoảng 15 lần mỗi giây, để chữ tới nhanh cũng không làm trang giật.
    const draw = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        bubble.innerHTML = renderMarkdown(answer) + (status ? statusHtml(status) : '');
        scrollToBottom(false);
      }, 60);
    };

    let result = null;
    let failure = null;
    let compacted = null;   // lượt này có tóm gọn thì ghi lại đã tốn bao nhiêu token: { inputTokens, outputTokens }

    // Gửi câu hỏi kèm phần còn gửi nguyên văn của cuộc trò chuyện.
    const ask = async () => {
      const parts = [];
      // Trí nhớ: ghi chú về người dùng và mục lục các cuộc trò chuyện khác.
      if (memoryOn) parts.push(await Memory.context(conversationId));
      // Nếu phần đầu cuộc trò chuyện này đã được tóm gọn thì gửi bản tóm tắt thay cho nó.
      const early = Compact.context(state.history, state.compact, conversationId, memoryOn);
      if (early) parts.push(early);
      const sent = Compact.view(state.history, state.compact);
      return Claude.send({
        model,
        history: sent.history,
        text,
        attachments: sent.lead.concat(attachments),
        web: state.web,
        context: parts.join('\n\n'),
        // Trao cho Claude công cụ đọc lại cuộc trò chuyện cũ và ghi nhớ, nếu người dùng đang bật trí nhớ.
        tools: memoryOn ? Memory.TOOLS : null,
        runTool: (name, input) => Memory.run(name, input, conversationId),
        describeTool: Memory.describe,
        signal: state.abort.signal,
        onDelta: (piece) => { answer += piece; status = ''; draw(); },
        onStatus: (s) => { status = s; draw(); },
      });
    };
    /* Tóm gọn phần cũ của cuộc trò chuyện. Trả về false nếu không còn gì để tóm gọn.
       why: 'due' (đã gần đầy), 'forced' (lượt trước bị đầy giữa chừng), 'rejected' (máy chủ vừa chê nặng, lỗi là error). */
    const squeeze = async (why, error) => {
      if (conversationId == null) return false;
      const done = await Compact.run({
        conversationId, history: state.history, compact: state.compact, model, text, attachments,
        why, error, again: !!compacted,
        signal: state.abort.signal,
        onStatus: (s) => { status = s; draw(); },
      });
      if (!done) return false;
      compacted = {
        inputTokens: ((compacted && compacted.inputTokens) || 0) + done.inputTokens,
        outputTokens: ((compacted && compacted.outputTokens) || 0) + done.outputTokens,
      };
      state.compact = done.compact;
      status = 'Đang suy nghĩ…';
      draw();
      return true;
    };

    try {
      // Chỉ tóm gọn khi cuộc trò chuyện đã nặng gần tới trần của Claude, hoặc khi lượt trước bị đầy giữa chừng.
      const forced = conversationId != null && state.compactNext === conversationId;
      if (forced) state.compactNext = null;
      if (forced || Compact.need(state.history, state.compact, text, attachments)) await squeeze(forced ? 'forced' : 'due');
      try {
        result = await ask();
      } catch (err) {
        // Máy chủ chê nặng ngay từ đầu: tóm gọn rồi gửi lại đúng một lần. Không còn gì để tóm gọn thì báo lỗi ban đầu.
        const tooBig = err && ['long', 'large', 'media'].includes(err.code) && !err.partial;
        if (!tooBig || !(await squeeze('rejected', err))) throw err;
        result = await ask();
      }
      answer = result.text;
    } catch (err) {
      failure = err;
      if (typeof err.partial === 'string') answer = err.partial;
    }

    clearTimeout(timer);
    state.abort = null;
    setSending(false);

    const stopped = failure && failure.code === 'stopped';

    if (answer) {
      bubble.innerHTML = renderMarkdown(answer);
      const record = result
        ? { content: answer, model: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens }
        : { content: answer, model, stopped: true };
      if (result && result.searches) record.searches = result.searches;
      if (result && result.sources.length) record.sources = result.sources;
      // Ghi lại cuộc trò chuyện đang nặng bao nhiêu, để lượt sau biết đã tới lúc tóm gọn chưa.
      if (result && result.contextTokens) record.contextTokens = result.contextTokens;
      const uses = (result && result.toolUses) || [];
      const recalls = uses.filter((name) => Memory.kind(name) === 'recall').length;
      const noted = uses.filter((name) => Memory.kind(name) === 'note').length;
      if (recalls) record.recalls = recalls;
      if (noted) record.noted = noted;
      setSources(el, record.sources);
      setMeta(el, result ? metaText(result.model, result.inputTokens, result.outputTokens, result.searches, recalls, noted) : 'Đã dừng');

      // Lưu cả câu hỏi và câu trả lời (kể cả dở dang) vào máy.
      const firstLine = (text || (attachments[0] && attachments[0].name) || 'Cuộc trò chuyện').split('\n', 1)[0].trim();
      const title = firstLine.length > 60 ? firstLine.slice(0, 60) + '…' : firstLine;
      try {
        state.conversationId = await Store.saveTurn(state.conversationId, title, model, { content: text, attachments }, record);
        state.history = await Store.getMessages(state.conversationId);
        await loadConversations();
        const current = state.conversations.find((c) => c.id === state.conversationId);
        if (current) $('title').textContent = current.title;
        // Vừa tóm gọn xong thì vẽ lại, để vạch ngăn nằm đúng chỗ.
        if (compacted) renderHistory();
      } catch {
        addNotice('Không lưu được cuộc trò chuyện vào máy. Có thể máy hết chỗ trống, hoặc trình duyệt đang chặn lưu trữ (ví dụ chế độ duyệt riêng tư).');
      }
    } else {
      // Không có chữ nào: bỏ hai bong bóng vừa thêm, trả câu hỏi và file về ô nhập để gửi lại cho tiện.
      el.remove();
      userEl.remove();
      input.value = text;
      resizeInput();
      state.pending = pending.concat(state.pending);
      renderPending();
      // Đã tóm gọn xong nhưng chưa có câu trả lời: vẫn vẽ lại để vạch ngăn hiện ra.
      if (compacted) renderHistory();
      if (!$('messages').children.length) showEmpty();
    }

    if (compacted) {
      const spent = Claude.cost(model, compacted.inputTokens, compacted.outputTokens, 0);
      addNotice('Cuộc trò chuyện đã dài nên app vừa tóm gọn phần cũ để chat tiếp được. Bạn vẫn xem được toàn bộ ở phía trên.'
        + (spent != null ? ' Việc tóm gọn tốn khoảng $' + (spent < 0.01 ? spent.toFixed(4) : spent.toFixed(2)) + '.' : ''), 'info');
    }

    if (result && result.webError) {
      // Key này chưa dùng được tìm web. Tắt nút Web để các câu sau không phải thử lại vô ích.
      state.web = false;
      Claude.saveCfg({ web: false });
      renderWeb();
      addNotice('Key này chưa dùng được tìm web, nên Claude đã trả lời không có web và app đã tắt nút Web. Máy chủ báo: ' + result.webError);
    }

    if (failure && failure.code === 'long' && answer && state.conversationId != null) {
      // Đầy giữa lúc Claude đang tra cứu (kết quả tra cứu làm tràn sức đọc). Lượt hỏi tới app sẽ tóm gọn phần cũ trước.
      state.compactNext = state.conversationId;
      addNotice('Cuộc trò chuyện đã đầy giữa lúc Claude đang làm việc, nên câu trả lời còn dở. Hãy nhắn "tiếp tục": app sẽ tóm gọn phần cũ rồi làm tiếp.');
    } else if (failure && !stopped) {
      addNotice(failure instanceof Claude.ChatError ? failure.message : 'Có lỗi không mong muốn. Hãy thử lại.');
      if (failure.code === 'key' || failure.code === 'nokey') openSettings();
    } else if (result && !answer) {
      addNotice('Claude không trả lời gì. Hãy thử hỏi lại.');
    } else if (result && result.stopReason === 'refusal') {
      addNotice('Claude đã từ chối yêu cầu này.');
    } else if (result && result.stopReason === 'model_context_window_exceeded') {
      // Đầy giữa lúc đang trả lời. Lượt hỏi tới app sẽ tóm gọn phần cũ trước.
      state.compactNext = state.conversationId;
      addNotice('Cuộc trò chuyện đã đầy sức đọc của Claude nên câu trả lời bị cắt. Hãy nhắn "tiếp tục": app sẽ tóm gọn phần cũ rồi trả lời tiếp.');
    } else if (result && result.stopReason === 'max_tokens') {
      addNotice('Câu trả lời bị cắt vì quá dài. Hãy nhắn "tiếp tục".');
    } else if (result && result.stopReason === 'pause_turn') {
      addNotice('Claude tìm kiếm lâu quá nên chưa trả lời xong. Hãy nhắn "tiếp tục".');
    }

    scrollToBottom(true);
    if (!isTouch()) input.focus();
  }

  // ---------- Đính kèm file ----------

  // Bảng chọn nhỏ của nút đính kèm: Ảnh, Video, File.
  function openAttachMenu() {
    $('attach-menu').hidden = false;
    $('attach').setAttribute('aria-expanded', 'true');
    // Trên máy tính, đưa con trỏ vào mục đầu để dùng được phím mũi tên.
    const first = $('attach-menu').querySelector('[data-pick]');
    if (first && !isTouch()) first.focus();
  }
  function closeAttachMenu() {
    $('attach-menu').hidden = true;
    $('attach').setAttribute('aria-expanded', 'false');
  }

  // Dòng chữ của một file đang được đọc. Video thì có thêm tiến độ, ví dụ "Đang cắt khung hình 12/60".
  const busyText = (p) => (p.note ? p.note + ' · ' + p.name : 'Đang đọc ' + p.name + '…');

  function renderPending() {
    const box = $('attachments');
    box.textContent = '';
    box.hidden = !state.pending.length;
    for (const p of state.pending) {
      const chip = document.createElement('span');
      chip.className = 'chip' + (p.status === 'busy' ? ' busy' : p.status === 'bad' ? ' bad' : '');
      chip.dataset.id = p.id;
      const name = document.createElement('span');
      name.className = 'chip-name';
      if (p.status === 'ok') {
        chip.append(fileBadge(p.att));
        name.textContent = Files.label(p.att);
      } else {
        const icon = document.createElement('span');
        icon.className = 'chip-icon';
        icon.textContent = p.status === 'busy' ? '…' : '!';
        chip.append(icon);
        name.textContent = p.status === 'busy' ? busyText(p) : p.name + ': ' + p.error;
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chip-remove';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Bỏ file ' + p.name);
      remove.addEventListener('click', () => {
        state.pending = state.pending.filter((x) => x.id !== p.id);
        renderPending();
      });
      chip.append(name, remove);
      box.append(chip);
    }
    // Đang đọc file thì chưa cho gửi, kẻo gửi thiếu file.
    $('send').disabled = state.pending.some((p) => p.status === 'busy');
  }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    for (const file of files) {
      if (state.pending.length >= 20) { addNotice('Mỗi tin nhắn gửi tối đa 20 file.'); break; }
      const item = { id: state.nextFileId++, name: file.name || 'file', status: 'busy' };
      state.pending.push(item);
      renderPending();
      try {
        item.att = await Files.read(file, (note) => {
          // Chỉ sửa dòng chữ của đúng file này, không vẽ lại cả hàng: video báo tiến độ hàng chục lần, vẽ lại hết sẽ nháy.
          item.note = note;
          const el = $('attachments').querySelector('.chip[data-id="' + item.id + '"] .chip-name');
          if (el) el.textContent = busyText(item);
        });
        item.status = 'ok';
      } catch (err) {
        item.status = 'bad';
        item.error = (err && err.message) || 'không đọc được';
      }
      // Người dùng có thể đã bỏ file này trong lúc chờ đọc.
      renderPending();
    }
  }

  // ---------- Nút Web ----------

  function renderWeb() {
    const btn = $('web');
    btn.setAttribute('aria-pressed', String(state.web));
    const label = state.web ? 'Tìm web: đang bật. Bấm để tắt.' : 'Tìm web: đang tắt. Bấm để bật.';
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }

  function resizeInput() {
    const input = $('input');
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 2, window.innerHeight * 0.4) + 'px';
  }

  // ---------- Cài đặt: API key ----------

  function renderKeyStatus() {
    const key = Claude.loadCfg().key;
    $('key-status').textContent = key ? 'Key ' + Claude.keyTail(key) : 'Chưa có key';
    $('key-current').textContent = key
      ? 'Đang dùng key kết thúc bằng ' + Claude.keyTail(key) + '. Dán key khác để thay.'
      : 'Máy này chưa có key.';
    $('key-delete').hidden = !key;
  }

  function openSettings() {
    closeSidebar();
    $('key-input').value = '';
    $('key-error').hidden = true;
    renderKeyStatus();
    const cfg = Claude.loadCfg();
    $('effort').value = cfg.effort;
    $('memory').checked = cfg.memory;
    $('notes-input').value = '';
    $('notes-error').hidden = true;
    renderNotes();
    renderMemoryStats();
    $('system-input').value = cfg.system;
    $('system-saved').hidden = true;
    $('settings').hidden = false;
    // Chưa có key thì đưa con trỏ vào ô nhập key luôn.
    if (!isTouch() && !cfg.key) $('key-input').focus();
  }
  function closeSettings() {
    $('key-input').value = '';
    $('settings').hidden = true;
  }

  // ---------- Cài đặt: trí nhớ ----------

  // Danh sách những điều Claude đang nhớ về người dùng. Người dùng xem, thêm và xóa được.
  function renderNotes() {
    const notes = Memory.loadNotes();
    $('notes-count').textContent = notes.length
      ? 'Claude đang nhớ ' + notes.length + ' điều về bạn:'
      : 'Claude chưa ghi nhớ điều gì về bạn. Trong lúc chat, cứ nói "nhớ giúp tôi rằng…", hoặc tự thêm ở ô dưới.';
    const box = $('notes-list');
    box.textContent = '';
    for (const n of notes) {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.className = 'note-text';
      text.textContent = n.text;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Xóa ghi chú: ' + n.text.slice(0, 60));
      remove.addEventListener('click', () => { Memory.removeNote(n.id); renderNotes(); });
      li.append(text, remove);
      box.append(li);
    }
    box.hidden = !notes.length;
    $('notes-clear').hidden = !notes.length;
  }

  // Cho biết mục lục đã sẵn sàng tới đâu, và lỗi gần nhất nếu việc tóm tắt không chạy được.
  async function renderMemoryStats() {
    const el = $('memory-stats');
    try {
      const s = await Memory.stats();
      let text = s.total
        ? 'Mục lục: đã tóm tắt ' + s.ready + ' trên ' + s.total + ' cuộc trò chuyện' + (s.working ? ', đang làm tiếp.' : '.')
        : 'Mục lục: chưa có cuộc trò chuyện nào.';
      if (s.lastError) text += ' Lần tóm tắt gần nhất bị lỗi: ' + s.lastError;
      el.textContent = text;
    } catch {
      el.textContent = '';
    }
  }

  function addNote(e) {
    e.preventDefault();
    const error = $('notes-error');
    const result = Memory.addNote($('notes-input').value);
    if (!result.ok) {
      error.textContent = result.message;
      error.hidden = false;
      return;
    }
    error.hidden = true;
    $('notes-input').value = '';
    renderNotes();
  }

  function clearNotes() {
    if (!confirm('Xóa MỌI ghi chú Claude đang nhớ về bạn? Không khôi phục được.')) return;
    Memory.clearNotes();
    renderNotes();
  }

  function saveKey(e) {
    e.preventDefault();
    const value = $('key-input').value.trim();
    const problem = Claude.checkKey(value);
    const error = $('key-error');
    if (problem) {
      error.textContent = problem;
      error.hidden = false;
      return;
    }
    if (!Claude.saveCfg({ key: value })) {
      error.textContent = 'Không lưu được vào máy. Có thể trình duyệt đang chặn lưu trữ (ví dụ chế độ duyệt riêng tư).';
      error.hidden = false;
      return;
    }
    closeSettings();
    renderKeyStatus();
    if (!state.history.length) showEmpty();
  }

  function deleteKey() {
    if (!confirm('Xóa API key khỏi máy này? Key vẫn còn hiệu lực ở Claude Console cho tới khi bạn xóa nó ở đó.')) return;
    Claude.clearKey();
    renderKeyStatus();
    if (!state.history.length) showEmpty();
  }

  async function wipe() {
    if (state.sending) return;
    if (!confirm('Xóa MỌI cuộc trò chuyện trong máy này? Không khôi phục được.')) return;
    await Store.clearAll();
    state.conversationId = null;
    state.history = [];
    state.compact = null;
    $('title').textContent = 'Cuộc trò chuyện mới';
    await loadConversations();
    showEmpty();
    closeSettings();
  }

  // ---------- Nối các nút bấm ----------

  $('new-chat').addEventListener('click', newChat);
  $('menu').addEventListener('click', openSidebar);
  $('scrim').addEventListener('click', closeSidebar);
  $('model').addEventListener('change', (e) => setModel(e.target.value));
  $('stop').addEventListener('click', () => { if (state.abort) state.abort.abort(); });
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('input').addEventListener('input', resizeInput);
  $('input').addEventListener('keydown', (e) => {
    // Trên máy tính: Enter để gửi, Shift+Enter để xuống dòng.
    // Trên điện thoại: Enter luôn xuống dòng, bấm nút Gửi để gửi.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || isTouch()) return;
    e.preventDefault();
    send();
  });

  $('open-settings').addEventListener('click', openSettings);
  $('close-settings').addEventListener('click', closeSettings);
  $('settings').addEventListener('click', (e) => { if (e.target === $('settings')) closeSettings(); });
  $('key-form').addEventListener('submit', saveKey);
  $('key-delete').addEventListener('click', deleteKey);
  $('effort').addEventListener('change', (e) => Claude.saveCfg({ effort: e.target.value }));
  $('memory').addEventListener('change', (e) => {
    Claude.saveCfg({ memory: e.target.checked });
    if (e.target.checked) Memory.catchUp();
  });
  $('notes-form').addEventListener('submit', addNote);
  $('notes-input').addEventListener('input', () => { $('notes-error').hidden = true; });
  $('notes-clear').addEventListener('click', clearNotes);
  $('system-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const saved = $('system-saved');
    saved.textContent = Claude.saveCfg({ system: $('system-input').value.trim() }) ? 'Đã lưu.' : 'Không lưu được vào máy.';
    saved.hidden = false;
  });
  $('system-input').addEventListener('input', () => { $('system-saved').hidden = true; });

  // Nút đính kèm mở bảng chọn Ảnh / Video / File. Mỗi mục có một ô chọn file riêng, chỉ nhận đúng loại đó.
  $('attach').addEventListener('click', () => { if ($('attach-menu').hidden) openAttachMenu(); else closeAttachMenu(); });
  $('attach-menu').addEventListener('click', (e) => {
    const item = e.target.closest('[data-pick]');
    if (!item) return;
    closeAttachMenu();
    // Mở bảng chọn file ngay trong chính lần bấm này. Làm trễ hơn thì iPhone không cho mở.
    $(item.dataset.pick).click();
  });
  $('attach-menu').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from($('attach-menu').querySelectorAll('[data-pick]'));
    const i = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i <= 0 ? items.length - 1 : i - 1);
    items[next].focus();
  });
  // Chạm ra ngoài thì đóng bảng chọn.
  // Dùng "pointerdown" (vừa chạm xuống) chứ không dùng "click": trên iPhone, chạm vào vùng trống không sinh ra click.
  document.addEventListener('pointerdown', (e) => {
    if ($('attach-menu').hidden) return;
    if (!(e.target instanceof Element) || !e.target.closest('.attach-wrap')) closeAttachMenu();
  });
  for (const id of ['file-image', 'file-video', 'file-input']) {
    $(id).addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';   // để chọn lại đúng file đó lần nữa vẫn được
      addFiles(files);
    });
  }
  // Dán ảnh chụp màn hình thẳng vào ô nhập (Ctrl + V).
  $('input').addEventListener('paste', (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  $('web').addEventListener('click', () => {
    state.web = !state.web;
    Claude.saveCfg({ web: state.web });
    renderWeb();
  });
  $('wipe').addEventListener('click', wipe);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('attach-menu').hidden) { closeAttachMenu(); $('attach').focus(); return; }
    if (!$('settings').hidden) closeSettings(); else closeSidebar();
  });

  // ---------- Khởi động ----------

  async function start() {
    const select = $('model');
    for (const m of Claude.MODELS) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name;
      select.append(opt);
    }
    const effort = $('effort');
    for (const e of Claude.EFFORTS) {
      const opt = document.createElement('option');
      opt.value = e.id;
      opt.textContent = e.name;
      effort.append(opt);
    }
    $('system-input').placeholder = Claude.DEFAULT_SYSTEM;
    renderWeb();
    $('build').textContent = 'Bản ' + BUILD;
    renderKeyStatus();
    showEmpty();
    try {
      await loadConversations();
    } catch {
      addNotice('Trình duyệt không cho lưu trữ, nên các cuộc trò chuyện sẽ không được giữ lại.');
    }
    if (!isTouch()) $('input').focus();

    // Trí nhớ: khi một cuộc trò chuyện vừa được tóm tắt và đặt lại tiêu đề thì vẽ lại danh sách.
    Memory.onChange = async (id) => {
      try { await loadConversations(); } catch { return; }
      const changed = state.conversations.find((c) => c.id === id);
      if (changed && id === state.conversationId) $('title').textContent = changed.title;
      if (!$('settings').hidden) renderMemoryStats();
    };
    // Tóm tắt ngầm những cuộc trò chuyện còn thiếu tóm tắt. Chờ một chút để không tranh với việc mở app.
    setTimeout(() => Memory.catchUp(), 2500);
    // Người dùng chuyển sang app khác: tranh thủ tóm tắt cuộc đang mở.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && !state.sending) Memory.touch(state.conversationId);
    });

    // Cất các file của app vào máy để mở được khi mạng chậm hoặc mất mạng.
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => { /* không có cũng không sao */ });
    }
  }

  start();
})();
