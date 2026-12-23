/* Tóm gọn cuộc trò chuyện dài.
   Mỗi lượt hỏi, app gửi lại cả cuộc trò chuyện cho Claude. Anthropic đặt ba mức trần cho một lần gửi:
   Claude đọc được tối đa 1 triệu token, lần gửi nặng tối đa 128 MB, và chứa tối đa 600 ảnh cùng trang PDF.
   Chat đủ lâu, nhất là khi kèm nhiều file nặng, thì sẽ chạm một trong ba mức đó và không gửi được nữa.

   Chỉ khi cuộc trò chuyện đã nặng gần tới trần (START), app mới tóm gọn. Chat bình thường không bao giờ bị tóm gọn.
   Lúc tóm gọn, app nhờ Claude viết một bản tóm tắt cho phần chữ cũ. Từ đó về sau app chỉ gửi:
   bản tóm tắt + các file gần đây còn vừa chỗ + vài lượt gần nhất nguyên văn.
   Trong máy vẫn lưu nguyên mọi tin nhắn, màn hình vẫn hiện đủ. Chỉ phần gửi cho Claude là được rút gọn. */
(function (root) {
  'use strict';

  const Store = root.Store;

  // Ba thước đo: tokens (token), bytes (dung lượng của lần gửi), media (số ảnh và trang PDF).
  const START = { tokens: 800000, bytes: 115e6, media: 600 };   // nặng tới mức này mới tóm gọn
  const AFTER = { tokens: 450000, bytes: 85e6, media: 350 };    // tóm gọn xong thì còn lại không quá mức này, để lâu nữa mới phải tóm gọn lại
  const NEWEST = { tokens: 700000, bytes: 105e6, media: 520 };  // riêng lượt gần nhất được rộng tay hơn, vì câu hỏi kế tiếp hay nhắc tới nó
  const TIGHT = { tokens: 200000, bytes: 40e6, media: 150 };    // dùng khi máy chủ vẫn chê nặng, hoặc khi bị đầy giữa lúc đang trả lời
  const OVERHEAD = 40000;       // token dành cho lời dặn nền và bản tóm tắt
  const FLOOR = 30000;          // luôn cố giữ nguyên văn ít nhất chừng này token của các lượt gần nhất
  const KEEP_TURNS = 6;         // số lượt hỏi đáp gần nhất được giữ nguyên văn, nếu còn vừa chỗ
  const CHUNK = 600000;         // ký tự: mỗi lần đưa cho Claude tóm gọn tối đa chừng này
  const FILE_CHARS = 30000;     // ký tự: phần chữ của mỗi file đính kèm được đưa vào để tóm gọn

  const PROMPT = 'Bạn giúp nén một cuộc trò chuyện dài giữa người dùng và một trợ lý AI, để trợ lý tiếp tục được mà không mất mạch. '
    + 'Người dùng sẽ đưa phần cũ của cuộc trò chuyện, có thể kèm một bản tóm tắt đã có từ trước. Hãy viết một bản tóm tắt để thay cho phần cũ đó. '
    + 'Sau này trợ lý chỉ còn bản tóm tắt này, không còn nguyên văn, nên hãy giữ lại mọi thứ cần để làm tiếp:\n'
    + '- Người dùng là ai và muốn gì: mục tiêu chung và từng yêu cầu cụ thể.\n'
    + '- Những gì đã làm, đã chốt, đã loại bỏ, kèm lý do.\n'
    + '- Sự kiện, tên riêng, con số, ngày tháng, đường link, đoạn code hay câu chữ quan trọng. Chỗ nào cần chính xác thì chép nguyên văn.\n'
    + '- Các file và ảnh người dùng đã gửi, và nội dung chính của chúng theo những gì đã bàn.\n'
    + '- Cách người dùng muốn được trả lời, và những điều họ đã sửa lại cho trợ lý.\n'
    + '- Việc còn dở và bước tiếp theo.\n'
    + 'Viết theo thứ tự thời gian, có tiêu đề cho từng phần, bằng ngôn ngữ của cuộc trò chuyện. '
    + 'Dài bao nhiêu cũng được miễn đủ ý, nhưng bỏ qua lời xã giao. Chỉ trả về bản tóm tắt, không thêm lời dẫn.';

  const who = (m) => (m.role === 'assistant' ? 'Trợ lý' : 'Người dùng');
  const textTokens = (s) => (s ? s.length / 2.5 : 0);
  const add = (sum, w) => { sum.tokens += w.tokens; sum.bytes += w.bytes; sum.media += w.media; };
  const fits = (used, w, room) => used.tokens + w.tokens <= room.tokens && used.bytes + w.bytes <= room.bytes && used.media + w.media <= room.media;

  /* Sức nặng của một file theo ba thước đo.
     Ảnh và khung hình video tính được khá sát. PDF và file chữ thì chỉ ước lượng được.
     sure = true: chỉ tính phần chắc chắn có (dùng khi quyết định đã phải tóm gọn chưa, để không tóm gọn oan).
     scale: hệ số chỉnh lại theo số đo thật của máy chủ, nếu có. */
  function fileWeight(a, sure, scale) {
    const k = scale || 1;
    if (a.kind === 'image') {
      // Claude chia ảnh thành các ô 28 điểm ảnh, mỗi ô một token, tối đa 4.784 token một ảnh.
      const tokens = Math.min(4784, a.w && a.h ? Math.ceil(a.w / 28) * Math.ceil(a.h / 28) : 1600) + 20;
      return { tokens, bytes: a.data.length, media: 1 };
    }
    if (a.kind === 'video') {
      return { tokens: a.frames.length * 1450 + 60, bytes: a.frames.reduce((n, f) => n + f.data.length, 0), media: a.frames.length };
    }
    if (a.kind === 'pdf') {
      // Không biết PDF có bao nhiêu trang, nên phần chắc chắn chỉ là: ít nhất một trang.
      if (sure) return { tokens: 0, bytes: a.data.length, media: 1 };
      const tokens = Math.max(3000, a.data.length / 80) * k;
      return { tokens, bytes: a.data.length, media: Math.max(1, Math.round(tokens / 3000)) };
    }
    const text = a.text || '';
    return { tokens: sure ? text.length / 3.5 : textTokens(text) * k + 30, bytes: text.length * (sure ? 1 : 2), media: 0 };
  }

  function messageWeight(m, sure) {
    const text = m.content || '';
    const w = { tokens: sure ? text.length / 3.5 : textTokens(text), bytes: text.length * (sure ? 1 : 2), media: 0 };
    for (const a of m.attachments || []) add(w, fileWeight(a, sure));
    return w;
  }

  /** Các tin nhắn còn được gửi nguyên văn cho Claude: những tin nằm sau phần đã tóm gọn. */
  function visible(history, compact) {
    return compact ? history.filter((m) => m.id > compact.upto) : history;
  }

  // Các file của phần đã tóm gọn mà app vẫn giữ lại cho Claude xem, cũ trước mới sau.
  function carried(history, compact) {
    if (!compact || !compact.carry || !compact.carry.length) return [];
    const byId = new Map(history.map((m) => [m.id, m]));
    const files = [];
    for (let i = compact.carry.length - 1; i >= 0; i--) {
      const ref = compact.carry[i];
      const m = byId.get(ref.id);
      if (m && m.attachments && m.attachments[ref.n]) files.push(m.attachments[ref.n]);
    }
    return files;
  }

  /* live là các tin nhắn còn gửi nguyên văn, cứ hai tin là một lượt: hỏi rồi đáp.
     Mỗi câu trả lời có ghi contextTokens = cả lần gửi nặng bao nhiêu token lúc hỏi câu đó (số của máy chủ).
     Hiệu contextTokens của hai lượt liền nhau = câu trả lời trước + câu hỏi này. Từ đó suy ra câu hỏi thứ t nặng bao nhiêu.
     Trả về null khi không có số đo dùng được. */
  function measuredQuestion(live, t, compact) {
    const a = live[2 * t + 1];
    if (!a || !a.contextTokens) return null;
    if (t === 0) return compact ? null : Math.max(0, a.contextTokens - 10000);
    const prev = live[2 * t - 1];
    const at = compact ? compact.at : 0;
    // Hai số đo nằm hai bên một lần tóm gọn thì không trừ cho nhau được.
    if (!prev.contextTokens || (prev.createdAt > at) !== (a.createdAt > at) || a.contextTokens < prev.contextTokens) return null;
    return Math.max(0, a.contextTokens - prev.contextTokens - textTokens(prev.content));
  }

  // Lượt hỏi đáp thứ t nặng bao nhiêu.
  function turnWeight(live, t, compact) {
    const q = live[2 * t];
    const a = live[2 * t + 1];
    const w = messageWeight(q);
    const measured = measuredQuestion(live, t, compact);
    if (measured != null) w.tokens = Math.max(measured, textTokens(q.content));
    w.tokens += textTokens(a.content);
    w.bytes += (a.content || '').length * 2;
    return w;
  }

  // Các file trong câu hỏi thứ t thật ra nặng gấp mấy lần con số ước lượng.
  function fileScale(live, t, compact) {
    const q = live[2 * t];
    const measured = measuredQuestion(live, t, compact);
    const guess = (q.attachments || []).reduce((n, a) => n + fileWeight(a).tokens, 0);
    if (measured == null || !guess) return 1;
    return Math.min(10, Math.max(0.1, (measured - textTokens(q.content)) / guess));
  }

  // Phần đang gửi đi (chưa kể tin nhắn mới) nặng bao nhiêu token, theo số đo gần nhất của máy chủ. null nếu chưa có số đo còn dùng được.
  function measuredTotal(live, compact) {
    const last = live[live.length - 1];
    if (!last || last.role !== 'assistant' || !last.contextTokens) return null;
    if (compact && last.createdAt <= compact.at) return null;   // số đo từ trước lần tóm gọn gần nhất thì đã cũ
    return last.contextTokens + textTokens(last.content);
  }

  /** Gửi thêm tin nhắn này thì cuộc trò chuyện đã nặng tới mức phải tóm gọn chưa? Chỉ tính phần chắc chắn có. */
  function need(history, compact, text, attachments) {
    const live = visible(history, compact);
    const kept = carried(history, compact);
    if (!live.length && !kept.length) return false;
    const total = messageWeight({ content: text, attachments }, true);
    total.tokens += measuredTotal(live, compact) || 0;
    for (const m of live) { const w = messageWeight(m, true); total.bytes += w.bytes; total.media += w.media; }
    for (const a of kept) { const w = fileWeight(a, true); total.bytes += w.bytes; total.media += w.media; }
    return total.tokens > START.tokens || total.bytes > START.bytes || total.media > START.media;
  }

  /* Tính xem giữ lại gì. fresh: sức nặng của tin nhắn sắp gửi. limits: mức muốn đạt sau khi tóm gọn.
     Thứ tự ưu tiên: các lượt gần nhất, rồi tới các file của phần bị cắt (mới trước, cũ sau). Phần chữ cũ thì được tóm tắt.
     Trả về { cut, carry, gone }: số tin nhắn đầu được thay bằng bản tóm tắt, các file được giữ lại, tên các file phải bỏ.
     Trả về null nếu không có gì đổi. */
  function plan(history, compact, live, fresh, limits) {
    const room = (l) => ({ tokens: Math.max(FLOOR, l.tokens - OVERHEAD - fresh.tokens), bytes: l.bytes - fresh.bytes, media: l.media - fresh.media });
    const usual = room(limits);
    const newest = limits === AFTER ? room(NEWEST) : usual;
    const used = { tokens: 0, bytes: 0, media: 0 };

    const turns = Math.floor(live.length / 2);
    let keep = 0;
    while (keep < Math.min(KEEP_TURNS, turns)) {
      const w = turnWeight(live, turns - keep - 1, compact);
      if (!fits(used, w, keep ? usual : newest)) break;
      add(used, w);
      keep++;
    }
    const cut = 2 * (turns - keep);

    const candidates = [];
    for (let t = cut / 2 - 1; t >= 0; t--) {
      const q = live[2 * t];
      const files = q.attachments || [];
      const scale = fileScale(live, t, compact);
      for (let n = files.length - 1; n >= 0; n--) candidates.push({ id: q.id, n, file: files[n], scale });
    }
    const before = (compact && compact.carry) || [];
    const byId = new Map(history.map((m) => [m.id, m]));
    for (const ref of before) {
      const m = byId.get(ref.id);
      const file = m && m.attachments && m.attachments[ref.n];
      if (file) candidates.push({ id: ref.id, n: ref.n, file, scale: ref.scale || 1 });
    }
    const carry = [];
    const gone = [];
    for (const c of candidates) {
      const w = fileWeight(c.file, false, c.scale);
      if (fits(used, w, usual)) { add(used, w); carry.push({ id: c.id, n: c.n, scale: c.scale }); } else gone.push(c.file.name);
    }
    if (!cut && carry.length === before.length) return null;
    return { cut, carry, gone: gone.reverse() };   // gone: cũ trước, mới sau
  }

  // Phần chữ của một tin nhắn để đưa vào bản tóm gọn. keptKeys: các file vẫn được giữ lại cho Claude xem.
  function textOf(m, keptKeys) {
    let t = m.content || '';
    (m.attachments || []).forEach((a, n) => {
      const kind = a.kind === 'image' ? 'Ảnh' : a.kind === 'video' ? 'Video' : a.kind === 'pdf' ? 'File PDF' : 'File';
      if (keptKeys.has(m.id + ':' + n)) {
        t += '\n[' + kind + ' đính kèm: ' + a.name + '. Trợ lý vẫn được xem nguyên file này.]';
      } else if (a.kind === 'text') {
        t += '\n[File đính kèm: ' + a.name + ']\n' + (a.text.length > FILE_CHARS ? a.text.slice(0, FILE_CHARS) + '\n[…đã lược bớt]' : a.text);
      } else {
        t += '\n[' + kind + ' đính kèm: ' + a.name + '. Nội dung của nó không có trong bản chép này.]';
      }
    });
    return t;
  }

  /**
   * Tóm gọn phần cũ của một cuộc trò chuyện.
   * o: { conversationId, history, compact, model, text, attachments, why, error, again, signal, onStatus(text) }
   *    text, attachments: tin nhắn sắp gửi.
   *    why: 'due' (đã gần đầy), 'forced' (lượt trước bị đầy giữa chừng), 'rejected' (máy chủ vừa chê nặng, lỗi nằm ở o.error).
   *    again: lượt này đã tóm gọn một lần rồi mà vẫn chưa đủ.
   * Trả về { compact, inputTokens, outputTokens }, hoặc null nếu không còn gì để tóm gọn.
   */
  async function run(o) {
    const Claude = root.Claude;
    const live = visible(o.history, o.compact);
    const fresh = messageWeight({ content: o.text, attachments: o.attachments });
    let limits = o.why === 'due' ? AFTER : TIGHT;
    // Máy chủ báo rõ cả lần gửi nặng bao nhiêu token. Trừ đi phần lịch sử đã biết thì ra đúng sức nặng của tin nhắn mới.
    if (o.why === 'rejected' && !o.again && o.error && o.error.tokens) {
      const known = measuredTotal(live, o.compact);
      if (known != null && o.error.tokens > known) { fresh.tokens = o.error.tokens - known; limits = AFTER; }
    }
    const p = plan(o.history, o.compact, live, fresh, limits);
    if (!p) return null;

    const prev = o.compact || {};
    const old = live.slice(0, p.cut);
    const keptKeys = new Set(p.carry.map((c) => c.id + ':' + c.n));

    // Chia phần cũ thành từng đoạn vừa sức đọc, cắt ở ranh giới giữa các tin nhắn.
    const chunks = [];
    let current = '';
    for (const m of old) {
      let piece = who(m) + ':\n' + textOf(m, keptKeys);
      if (piece.length > CHUNK) piece = piece.slice(0, CHUNK / 2) + '\n[…đã lược bớt phần giữa…]\n' + piece.slice(-CHUNK / 2);
      if (current && current.length + piece.length > CHUNK) { chunks.push(current); current = ''; }
      current += (current ? '\n\n' : '') + piece;
    }
    if (current) chunks.push(current);

    // Đã từng tóm gọn thì bản tóm tắt cũ được gộp vào bản mới. Nhiều đoạn thì gộp dần từng đoạn một.
    let summary = prev.summary || '';
    let inputTokens = 0;
    let outputTokens = 0;
    for (let i = 0; i < chunks.length; i++) {
      if (o.onStatus) {
        o.onStatus('Cuộc trò chuyện đã dài. Đang tóm gọn phần cũ để chat tiếp' + (chunks.length > 1 ? ' (đoạn ' + (i + 1) + ' trên ' + chunks.length + ')' : '') + '…');
      }
      const text = (summary ? '<ban_tom_tat_hien_co>\n' + summary + '\n</ban_tom_tat_hien_co>\n\n' : '')
        + '<phan_tiep_theo>\n' + chunks[i] + '\n</phan_tiep_theo>\n\n'
        + (summary ? 'Hãy viết lại bản tóm tắt cho đầy đủ: gộp bản tóm tắt hiện có với phần tiếp theo.' : 'Hãy viết bản tóm tắt cho phần trên.');
      let r;
      try {
        r = await Claude.send({ model: o.model, system: PROMPT, history: [], text, web: false, effort: 'medium', maxTokens: 32000, signal: o.signal });
      } catch (e) {
        // Phần chữ dở dang ở đây là bản tóm tắt dở, không phải câu trả lời cho người dùng.
        e.partial = '';
        throw e;
      }
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
      if (!r.text.trim() || r.stopReason === 'refusal') {
        throw new Claude.ChatError('compact', 'Không tóm gọn được phần cũ của cuộc trò chuyện. Hãy mở cuộc trò chuyện mới.');
      }
      summary = r.text.trim();
    }

    const compact = {
      upto: p.cut ? old[old.length - 1].id : prev.upto,   // mã của tin nhắn cuối cùng đã nằm trong bản tóm tắt
      summary,
      at: Date.now(),
      turns: (prev.turns || 0) + p.cut / 2,
      carry: p.carry,                                     // các file của phần đã tóm gọn vẫn được gửi kèm, mới trước cũ sau
      gone: (prev.gone || []).concat(p.gone).slice(-40),  // tên các file không còn gửi cho Claude nữa (chỉ nhớ 40 tên gần nhất)
      goneCount: (prev.goneCount || 0) + p.gone.length,
    };
    await Store.patchConversation(o.conversationId, { compact });
    return { compact, inputTokens, outputTokens };
  }

  /**
   * Phần lịch sử thật sự gửi cho Claude.
   * Trả về { history, lead }. Các file được giữ lại của phần đã tóm gọn nằm ở đầu tin nhắn đầu tiên còn lại.
   * Nếu không còn tin nhắn nào thì chúng nằm trong lead, để app gắn vào đầu tin nhắn mới.
   */
  function view(history, compact) {
    const live = visible(history, compact);
    const files = carried(history, compact);
    if (!files.length) return { history: live, lead: [] };
    if (!live.length || live[0].role !== 'user') return { history: live, lead: files };
    const first = Object.assign({}, live[0], { attachments: files.concat(live[0].attachments || []) });
    return { history: [first].concat(live.slice(1)), lead: [] };
  }

  /** Đoạn thêm vào lời dặn nền để Claude biết phần đầu đã được tóm gọn. canRead: Claude có công cụ đọc lại nguyên văn không. */
  function context(history, compact, conversationId, canRead) {
    if (!compact) return '';
    const names = (list) => list.map((n) => '"' + n + '"').join(', ');
    const kept = carried(history, compact).map((a) => a.name);
    const gone = compact.gone || [];
    const more = (compact.goneCount || 0) - gone.length;
    return '## Phần đầu của cuộc trò chuyện này\n'
      + 'Cuộc trò chuyện này đã dài, nên app đã thay ' + compact.turns + ' lượt hỏi đáp đầu tiên bằng bản tóm tắt dưới đây. '
      + 'Các tin nhắn bên dưới là những lượt gần nhất, nguyên văn. Hãy coi bản tóm tắt là trí nhớ của bạn về phần đầu và tiếp tục tự nhiên, '
      + 'không cần nhắc tới việc tóm gọn trừ khi người dùng hỏi.'
      + (kept.length ? '\nCác file sau của phần đầu vẫn được giữ nguyên cho bạn xem. App đặt chúng ở đầu tin nhắn đầu tiên bên dưới: ' + names(kept) + '.' : '')
      + (gone.length
        ? '\nCác file sau của phần đầu không còn trong tầm nhìn của bạn: ' + names(gone) + (more > 0 ? ' và ' + more + ' file khác' : '')
          + '. Khi cần xem lại file nào, hãy nhờ người dùng gửi lại file đó.'
        : '')
      + (canRead && conversationId != null
        ? '\nNguyên văn phần chữ của phần đầu vẫn lưu trong máy: khi cần một chi tiết mà bản tóm tắt không có, hãy đọc lại bằng read_conversation với mã số ' + conversationId + '.'
        : '')
      + '\n\n<tom_tat_phan_dau>\n' + compact.summary + '\n</tom_tat_phan_dau>';
  }

  root.Compact = { START, AFTER, visible, need, run, view, context };
})(window);
