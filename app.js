/* Giao diện của app chat.
   File này vẽ màn hình và nối các nút bấm. Việc lưu trữ nằm ở store.js, việc gọi Claude nằm ở claude.js. */
(function () {
  'use strict';

  // Số phiên bản. Sửa app thì tăng số này và tăng cả CACHE trong sw.js cho khớp.
  const BUILD = '1';

  const Store = window.Store;
  const Claude = window.Claude;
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
    history: [],          // các tin nhắn của cuộc trò chuyện đang mở, gửi kèm mỗi lần hỏi
    sending: false,
    abort: null,
  };

  const fmtInt = new Intl.NumberFormat('vi-VN');

  function metaText(modelId, inputTokens, outputTokens) {
    const m = Claude.modelOf(modelId);
    // Máy chủ có thể trả lời bằng model dự phòng, khi đó hiện đúng mã nó báo về.
    const parts = [m ? m.name : String(modelId || '').replace(/^claude-/, '')];
    if (inputTokens != null && outputTokens != null) {
      parts.push(fmtInt.format(inputTokens) + ' token vào');
      parts.push(fmtInt.format(outputTokens) + ' token ra');
      const cost = Claude.cost(modelId, inputTokens, outputTokens);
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

    state.conversationId = id;
    state.history = await Store.getMessages(id);
    $('title').textContent = conversation.title;
    if (Claude.modelOf(conversation.model)) setModel(conversation.model);

    $('messages').textContent = '';
    for (const m of state.history) {
      const el = addMessage(m.role, m.content);
      if (m.role === 'assistant') setMeta(el, m.stopped ? 'Đã dừng' : metaText(m.model, m.inputTokens, m.outputTokens));
    }
    renderConversations();
    scrollToBottom(true);
  }

  async function deleteConversation(c) {
    if (state.sending) return;
    if (!confirm('Xóa cuộc trò chuyện "' + c.title + '"? Không khôi phục được.')) return;
    await Store.deleteConversation(c.id);
    if (state.conversationId === c.id) newChat();
    await loadConversations();
  }

  function newChat() {
    if (state.sending) return;
    state.conversationId = null;
    state.history = [];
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

  function addMessage(role, text) {
    const empty = $('empty');
    if (empty) empty.remove();

    const el = document.createElement('div');
    el.className = 'msg ' + role;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (role === 'assistant') bubble.innerHTML = renderMarkdown(text);
    else bubble.textContent = text;
    el.append(bubble);
    $('messages').append(el);
    return el;
  }

  function setMeta(el, text) {
    let meta = el.querySelector('.meta');
    if (!meta) { meta = document.createElement('div'); meta.className = 'meta'; el.append(meta); }
    meta.textContent = text;
  }

  function addNotice(text) {
    addMessage('notice', text);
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
  }

  async function send() {
    const input = $('input');
    const text = input.value.trim();
    if (!text || state.sending) return;
    if (!Claude.loadCfg().key) return openSettings();

    input.value = '';
    resizeInput();
    const userEl = addMessage('user', text);
    const el = addMessage('assistant', '');
    const bubble = el.querySelector('.bubble');
    bubble.innerHTML = '<span class="thinking"><span class="dots"><i></i><i></i><i></i></span>Đang suy nghĩ…</span>';
    scrollToBottom(true);

    setSending(true);
    state.abort = new AbortController();
    const model = state.model;

    let answer = '';
    let timer = null;
    // Vẽ lại tối đa khoảng 15 lần mỗi giây, để chữ tới nhanh cũng không làm trang giật.
    const draw = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        bubble.innerHTML = renderMarkdown(answer);
        scrollToBottom(false);
      }, 60);
    };

    let result = null;
    let failure = null;
    try {
      result = await Claude.send({
        model,
        history: state.history,
        text,
        signal: state.abort.signal,
        onDelta: (piece) => { answer += piece; draw(); },
      });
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
      setMeta(el, result ? metaText(result.model, result.inputTokens, result.outputTokens) : 'Đã dừng');

      // Lưu cả câu hỏi và câu trả lời (kể cả dở dang) vào máy.
      const firstLine = text.split('\n', 1)[0].trim();
      const title = firstLine.length > 60 ? firstLine.slice(0, 60) + '…' : firstLine;
      try {
        state.conversationId = await Store.saveTurn(state.conversationId, title, model, text, record);
        state.history = await Store.getMessages(state.conversationId);
        await loadConversations();
        const current = state.conversations.find((c) => c.id === state.conversationId);
        if (current) $('title').textContent = current.title;
      } catch {
        addNotice('Không lưu được cuộc trò chuyện vào máy. Có thể trình duyệt đang chặn lưu trữ (ví dụ chế độ duyệt riêng tư).');
      }
    } else {
      // Không có chữ nào: bỏ hai bong bóng vừa thêm và trả câu hỏi về ô nhập để gửi lại cho tiện.
      el.remove();
      userEl.remove();
      input.value = text;
      resizeInput();
      if (!$('messages').children.length) showEmpty();
    }

    if (failure && !stopped) {
      addNotice(failure instanceof Claude.ChatError ? failure.message : 'Có lỗi không mong muốn. Hãy thử lại.');
      if (failure.code === 'key' || failure.code === 'nokey') openSettings();
    } else if (result && result.stopReason === 'refusal') {
      addNotice('Claude đã từ chối yêu cầu này.');
    } else if (result && result.stopReason === 'max_tokens') {
      addNotice('Câu trả lời bị cắt vì quá dài. Hãy nhắn "tiếp tục".');
    }

    scrollToBottom(true);
    if (!isTouch()) input.focus();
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
    $('settings').hidden = false;
    if (!isTouch()) $('key-input').focus();
  }
  function closeSettings() {
    $('key-input').value = '';
    $('settings').hidden = true;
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
  $('wipe').addEventListener('click', wipe);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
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
    $('build').textContent = 'Bản ' + BUILD;
    renderKeyStatus();
    showEmpty();
    try {
      await loadConversations();
    } catch {
      addNotice('Trình duyệt không cho lưu trữ, nên các cuộc trò chuyện sẽ không được giữ lại.');
    }
    if (!isTouch()) $('input').focus();

    // Cất các file của app vào máy để mở được khi mạng chậm hoặc mất mạng.
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => { /* không có cũng không sao */ });
    }
  }

  start();
})();
