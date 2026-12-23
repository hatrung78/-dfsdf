/* Trí nhớ của app.
   Claude không tự nhớ gì giữa các cuộc trò chuyện. App giữ trí nhớ hộ nó, theo ba lớp:
     1. Ghi chú lâu dài về người dùng: Claude tự ghi khi nghe được điều đáng nhớ. Lần nào hỏi cũng được gửi kèm.
     2. Mục lục các cuộc trò chuyện trước: mỗi cuộc một dòng tiêu đề và tóm tắt. Lần nào hỏi cũng được gửi kèm,
        nên Claude biết ngay trước đây đã bàn những gì, kể cả khi người dùng nói bằng lời khác.
     3. Công cụ: khi cần chi tiết, Claude yêu cầu đọc lại trọn một cuộc trò chuyện, hoặc tìm theo từ khóa.
   Claude chỉ YÊU CẦU. Code trong file này mới là thứ THỰC HIỆN, rồi đưa kết quả lại cho Claude.
   Mọi thứ lưu trong máy này. Chỉ những gì Claude cần đọc mới được gửi tới Anthropic. */
(function (root) {
  'use strict';

  const Store = root.Store;

  const NOTES_KEY = 'chat-claude:notes';
  const MAX_NOTES = 150;            // số ghi chú tối đa
  const MAX_NOTE_CHARS = 600;       // độ dài tối đa của một ghi chú
  const INDEX_FULL = 60;            // số cuộc trò chuyện gần nhất hiện kèm tóm tắt trong mục lục
  const INDEX_TITLES = 300;         // các cuộc cũ hơn chỉ hiện tiêu đề
  const MAX_READ = 400000;          // số ký tự tối đa khi đọc lại một cuộc trò chuyện
  const MAX_HITS = 12;              // số đoạn tối đa trả về cho một lần tìm
  const SUMMARY_MODEL = 'claude-haiku-5-5';   // model viết tóm tắt: nhanh và rẻ, đủ giỏi cho việc này
  const SUMMARY_INPUT = 240000;     // số ký tự tối đa của cuộc trò chuyện đưa cho model tóm tắt
  const SUMMARY_MIN = 300;          // cuộc trò chuyện ngắn hơn mức này thì tiêu đề là đủ, không cần tóm tắt
  const SUMMARY_PER_SESSION = 40;   // mỗi lần mở app tóm tắt tối đa chừng này cuộc

  /* ---------- Lời hướng dẫn cho Claude ---------- */

  const GUIDE = [
    '## Trí nhớ',
    'Bạn không tự nhớ gì giữa các cuộc trò chuyện. App giữ trí nhớ hộ bạn, lưu ngay trong máy của người dùng, gồm hai phần dưới đây. '
      + 'Hãy dùng chúng như một người quen lâu năm nhớ về bạn mình: tự nhiên, không cần nói rằng bạn đang đọc ghi chú hay mục lục.',
    'Ghi chú lâu dài (thẻ ghi_chu): những điều bạn đã ghi lại về người dùng. Khi người dùng cho biết điều đáng nhớ lâu dài, hãy gọi save_note ngay trong lượt đó: '
      + 'tên, công việc, dự án đang làm, thiết bị, sở thích, cách họ muốn được trả lời, điều họ sửa lại cho bạn, hoặc bất cứ điều gì họ bảo bạn nhớ. '
      + 'Mỗi ghi chú một ý, viết đủ ngữ cảnh để đọc riêng vẫn hiểu. Đừng ghi chuyện chỉ có ích trong cuộc trò chuyện này, và đừng ghi mật khẩu, API key hay số thẻ. '
      + 'Ghi chú đã sai hoặc đã cũ thì thay bằng replace_id, hoặc xóa bằng delete_note.',
    'Các cuộc trò chuyện trước (thẻ muc_luc): mỗi dòng gồm mã số, ngày, tiêu đề và tóm tắt. Tóm tắt chỉ đủ để biết cuộc trò chuyện nói về gì. '
      + 'Khi câu hỏi dựa vào chuyện đã bàn trước đó, hãy gọi read_conversation để đọc lại cuộc trò chuyện liên quan rồi mới trả lời. '
      + 'Đừng trả lời chỉ từ tóm tắt, và đừng nói rằng bạn không nhớ. Không thấy trong mục lục thì thử search_conversations với vài từ khóa khác nhau. '
      + 'Câu hỏi không liên quan tới chuyện cũ thì không cần tra.',
  ].join('\n\n');

  // Mô tả công cụ gửi cho Claude. Claude đọc phần description để biết khi nào nên dùng.
  const TOOLS = [
    {
      name: 'read_conversation',
      description: 'Đọc lại toàn bộ một cuộc trò chuyện trước đây của người dùng theo mã số (lấy từ mục lục, list_conversations hoặc search_conversations). '
        + 'Đây là cách chắc chắn nhất để biết trước đây đã bàn gì, vì mục lục chỉ có tóm tắt.',
      input_schema: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'Mã số của cuộc trò chuyện.' } },
        required: ['id'],
      },
    },
    {
      name: 'search_conversations',
      description: 'Tìm theo từ khóa trong nội dung, tiêu đề và tóm tắt của mọi cuộc trò chuyện trước đây. Trả về các đoạn khớp kèm mã số cuộc trò chuyện. '
        + 'Dùng khi cần tìm một chi tiết cụ thể (một cái tên, con số, câu nói) mà mục lục không nhắc tới. Việc tìm là so chữ, không hiểu nghĩa, '
        + 'nên hãy dùng từ khóa ngắn, cụ thể, và thử vài cách nói khác nhau nếu lần đầu không ra. Không phân biệt dấu tiếng Việt và chữ hoa.',
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Một vài từ khóa, cách nhau bằng dấu cách.' } },
        required: ['query'],
      },
    },
    {
      name: 'list_conversations',
      description: 'Xem mục lục đầy đủ các cuộc trò chuyện trước đây (mã số, ngày, tiêu đề, tóm tắt), mới nhất trước. '
        + 'Mục lục trong lời dặn nền chỉ kèm tóm tắt cho những cuộc gần đây. Dùng công cụ này khi cần xem tóm tắt của các cuộc cũ hơn.',
      input_schema: {
        type: 'object',
        properties: {
          offset: { type: 'integer', description: 'Bỏ qua bao nhiêu cuộc mới nhất. Mặc định 0.' },
          limit: { type: 'integer', description: 'Số cuộc muốn xem. Mặc định 60.' },
        },
      },
    },
    {
      name: 'save_note',
      description: 'Ghi một điều đáng nhớ lâu dài về người dùng vào trí nhớ của app. Ghi chú sẽ có sẵn trong mọi cuộc trò chuyện sau này. '
        + 'Người dùng xem và xóa được các ghi chú trong phần Cài đặt.',
      input_schema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Một ý, viết đủ ngữ cảnh để đọc riêng vẫn hiểu. Tối đa ' + MAX_NOTE_CHARS + ' ký tự.' },
          replace_id: { type: 'integer', description: 'Mã số ghi chú cũ mà ghi chú này thay thế. Bỏ trống nếu là điều mới.' },
        },
        required: ['text'],
      },
    },
    {
      name: 'delete_note',
      description: 'Xóa một ghi chú theo mã số, khi nó đã sai, đã cũ, hoặc người dùng bảo quên đi.',
      input_schema: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'Mã số của ghi chú.' } },
        required: ['id'],
      },
    },
  ];

  const KINDS = { read_conversation: 'recall', search_conversations: 'recall', list_conversations: 'recall', save_note: 'note', delete_note: 'note' };
  const kind = (name) => KINDS[name] || '';

  /* ---------- Việc lặt vặt ---------- */

  // Bỏ dấu và đổi về chữ thường, để "Sổ chi tiêu" khớp với "so chi tieu".
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  const day = (ms) => {
    const d = new Date(ms);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };
  const who = (m) => (m.role === 'assistant' ? 'Claude' : 'Người dùng');

  // Phần chữ của một tin nhắn, kèm tên các file đã đính kèm. fileChars: lấy bao nhiêu ký tự của mỗi file chữ.
  function textOf(m, fileChars) {
    let t = m.content || '';
    if (m.attachments && m.attachments.length) {
      t += (t ? '\n' : '') + '[Đính kèm: ' + m.attachments.map((a) => a.name).join(', ') + ']';
      // Chữ rút từ file Word, Excel, file chữ cũng tìm và đọc lại được. Ảnh và PDF thì chỉ còn tên.
      for (const a of m.attachments) {
        if (a.kind !== 'text') continue;
        const body = fileChars && a.text.length > fileChars ? a.text.slice(0, fileChars) + '\n[…đã lược bớt]' : a.text;
        t += '\n[Nội dung file ' + a.name + ']\n' + body;
      }
    }
    return t;
  }

  /* ---------- Lớp 1: ghi chú lâu dài về người dùng ---------- */

  function loadNotes() {
    try {
      const list = JSON.parse(localStorage.getItem(NOTES_KEY) || '[]');
      return Array.isArray(list) ? list.filter((n) => n && typeof n.text === 'string' && Number.isFinite(n.id)) : [];
    } catch { return []; }
  }
  function storeNotes(list) {
    try { localStorage.setItem(NOTES_KEY, JSON.stringify(list)); return true; } catch { return false; }
  }

  /** Thêm một ghi chú. replaceId: mã ghi chú cũ bị thay thế (nếu có). Trả về { ok, message }. */
  function addNote(text, replaceId) {
    const clean = oneLine(text);
    if (!clean) return { ok: false, message: 'Ghi chú đang trống.' };
    if (clean.length > MAX_NOTE_CHARS) return { ok: false, message: 'Ghi chú dài quá ' + MAX_NOTE_CHARS + ' ký tự. Hãy viết gọn lại, mỗi ghi chú một ý.' };
    // Không bao giờ cất API key vào ghi chú, vì ghi chú được gửi kèm mọi câu hỏi.
    if (/sk-ant-[A-Za-z0-9_-]{10,}/.test(clean)) return { ok: false, message: 'Không lưu API key vào ghi chú.' };

    let list = loadNotes();
    if (replaceId != null && replaceId !== '') list = list.filter((n) => n.id !== Number(replaceId));
    if (list.some((n) => n.text === clean)) return { ok: true, message: 'Điều này đã có trong ghi chú rồi.' };
    if (list.length >= MAX_NOTES) return { ok: false, message: 'Đã có ' + MAX_NOTES + ' ghi chú, là mức tối đa. Hãy xóa hoặc gộp bớt ghi chú cũ rồi lưu lại.' };

    const id = list.reduce((max, n) => Math.max(max, n.id), 0) + 1;
    list.push({ id, text: clean, at: Date.now() });
    if (!storeNotes(list)) return { ok: false, message: 'Không lưu được ghi chú vào máy.' };
    return { ok: true, message: 'Đã ghi nhớ (ghi chú #' + id + ').' };
  }

  function removeNote(id) {
    const list = loadNotes();
    const rest = list.filter((n) => n.id !== Number(id));
    return rest.length !== list.length && storeNotes(rest);
  }

  function clearNotes() {
    try { localStorage.removeItem(NOTES_KEY); } catch { /* không xóa được thì thôi */ }
  }

  /* ---------- Lớp 2: mục lục các cuộc trò chuyện ---------- */

  // Tiêu đề các cuộc trò chuyện, nhớ tạm để hiện dòng "Đang đọc lại: …" cho người dùng.
  let titles = new Map();

  const indexLine = (c, withSummary) => '#' + c.id + ' | ' + day(c.updatedAt) + ' | ' + oneLine(c.title)
    + (withSummary && c.summary ? ' | ' + oneLine(c.summary) : '');

  async function others(currentId) {
    try {
      return (await Store.listConversations()).filter((c) => c.id !== currentId);
    } catch { return []; }
  }

  /** Phần trí nhớ gửi kèm mỗi câu hỏi: lời hướng dẫn, các ghi chú, và mục lục. currentId: cuộc trò chuyện đang mở, không cần đưa vào mục lục. */
  async function context(currentId) {
    const list = await others(currentId);
    titles = new Map(list.map((c) => [c.id, c.title]));
    const notes = loadNotes();

    const noteLines = notes.length
      ? notes.map((n) => '#' + n.id + ' (ghi ngày ' + day(n.at) + '): ' + n.text).join('\n')
      : 'Chưa có ghi chú nào.';

    const lines = list.slice(0, INDEX_TITLES).map((c, i) => indexLine(c, i < INDEX_FULL));
    if (list.length > INDEX_FULL) lines.splice(INDEX_FULL, 0, '(Các cuộc cũ hơn chỉ ghi tiêu đề. Xem tóm tắt bằng list_conversations.)');
    if (list.length > INDEX_TITLES) lines.push('(Còn ' + (list.length - INDEX_TITLES) + ' cuộc cũ hơn nữa. Xem bằng list_conversations.)');
    const index = list.length ? 'Mã số | ngày gần nhất | tiêu đề | tóm tắt\n' + lines.join('\n') : 'Chưa có cuộc trò chuyện nào khác.';

    return GUIDE + '\n\n<ghi_chu>\n' + noteLines + '\n</ghi_chu>\n\n<muc_luc>\n' + index + '\n</muc_luc>';
  }

  /* ---------- Lớp 3: công cụ ---------- */

  async function list(input, currentId) {
    const offset = Math.max(0, Number(input && input.offset) || 0);
    const limit = Math.max(1, Math.min(200, Number(input && input.limit) || 60));
    const all = await others(currentId);
    if (!all.length) return 'Máy này chưa có cuộc trò chuyện nào khác.';
    const page = all.slice(offset, offset + limit);
    if (!page.length) return 'Chỉ có ' + all.length + ' cuộc trò chuyện khác, không còn cuộc nào ở vị trí này.';
    return 'Có ' + all.length + ' cuộc trò chuyện khác. Dưới đây là các cuộc từ ' + (offset + 1) + ' tới ' + (offset + page.length)
      + '. Mã số | ngày gần nhất | tiêu đề | tóm tắt:\n' + page.map((c) => indexLine(c, true)).join('\n');
  }

  async function search(input, currentId) {
    const query = String((input && input.query) || '');
    const terms = fold(query).split(/\s+/).filter((w) => w.length > 1);
    if (!terms.length) return 'Chưa có từ khóa để tìm.';
    const conversations = new Map((await others(currentId)).map((c) => [c.id, c]));

    // Khớp nguyên từ, để "da" không khớp nhầm vào "danh".
    const patterns = terms.map((t) => new RegExp('(^|[^a-z0-9])' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9])'));
    // Hỏi nhiều từ khóa thì phải khớp ít nhất một nửa số từ.
    const need = Math.ceil(terms.length / 2);

    const hits = [];
    const found = new Set();
    // Xem lần lượt từng tin nhắn chứ không nạp hết vào bộ nhớ, vì tin nhắn có thể kèm ảnh và file rất nặng.
    await Store.eachMessage((m) => {
      const c = conversations.get(m.conversationId);
      if (!c) return;
      const raw = textOf(m);
      const folded = fold(raw);
      const about = fold(c.title + ' ' + (c.summary || ''));
      let score = 0;
      let matched = 0;
      let first = -1;
      for (const p of patterns) {
        const at = folded.search(p);
        if (at !== -1) { score += 2; matched++; if (first === -1 || at < first) first = at; }
        else if (p.test(about)) { score += 1; matched++; }
      }
      if (first === -1 || matched < need) return;
      // Bỏ dấu có thể làm lệch vị trí vài ký tự, nên lấy rộng ra hai bên.
      const from = Math.max(0, first - 250);
      const snippet = (from > 0 ? '…' : '') + raw.slice(from, first + 450).trim() + (first + 450 < raw.length ? '…' : '');
      found.add(c.id);
      hits.push({ score, at: m.createdAt, text: 'Cuộc trò chuyện #' + c.id + ' "' + c.title + '" (' + day(m.createdAt) + '), ' + who(m) + ' viết:\n' + snippet });
    });

    // Cuộc trò chuyện có tiêu đề hoặc tóm tắt khớp, dù không tin nhắn nào chứa đúng từ khóa.
    for (const c of conversations.values()) {
      if (found.has(c.id)) continue;
      const about = fold(c.title + ' ' + (c.summary || ''));
      const matched = patterns.filter((p) => p.test(about)).length;
      if (matched < need) continue;
      hits.push({ score: matched, at: c.updatedAt, text: 'Cuộc trò chuyện #' + c.id + ' "' + c.title + '" (' + day(c.updatedAt) + '), khớp ở tiêu đề hoặc tóm tắt:\n' + (c.summary || c.title) });
    }

    if (!hits.length) return 'Không tìm thấy đoạn nào khớp với: ' + query + '. Hãy thử từ khóa khác, hoặc xem mục lục rồi đọc lại cuộc trò chuyện có vẻ liên quan.';

    // Khớp nhiều từ khóa hơn thì xếp trước. Bằng nhau thì cái mới hơn xếp trước.
    hits.sort((a, b) => b.score - a.score || b.at - a.at);
    return 'Tìm thấy ' + hits.length + ' đoạn' + (hits.length > MAX_HITS ? ', dưới đây là ' + MAX_HITS + ' đoạn khớp nhất' : '')
      + '. Cần chi tiết thì đọc lại cả cuộc trò chuyện bằng read_conversation.\n\n' + hits.slice(0, MAX_HITS).map((h) => h.text).join('\n\n---\n\n');
  }

  async function read(input) {
    const id = Number(input && input.id);
    const c = await Store.getConversation(id);
    if (!c) return 'Không có cuộc trò chuyện nào mang mã số ' + (input && input.id) + '.';
    const messages = await Store.getMessages(id);
    const body = messages.map((m) => who(m) + ' (' + day(m.createdAt) + '):\n' + textOf(m)).join('\n\n');
    const head = 'Cuộc trò chuyện #' + c.id + ' "' + c.title + '", bắt đầu ngày ' + day(c.createdAt) + ', lần cuối ngày ' + day(c.updatedAt) + ':\n\n';
    if (body.length <= MAX_READ) return head + body;
    // Dài quá thì giữ phần đầu và phần cuối, là hai chỗ thường quan trọng nhất.
    const half = MAX_READ / 2;
    return head + body.slice(0, half) + '\n\n[…cuộc trò chuyện dài quá, phần giữa đã bị lược bớt. Dùng search_conversations để tìm chi tiết ở phần giữa…]\n\n' + body.slice(-half);
  }

  /** Chạy một công cụ mà Claude yêu cầu. Luôn trả về chữ, kể cả khi lỗi, để Claude biết chuyện gì xảy ra. */
  async function run(name, input, currentId) {
    try {
      if (name === 'read_conversation') return await read(input);
      if (name === 'search_conversations') return await search(input, currentId);
      if (name === 'list_conversations') return await list(input, currentId);
      if (name === 'save_note') return addNote(input && input.text, input && input.replace_id).message;
      if (name === 'delete_note') return removeNote(input && input.id) ? 'Đã xóa ghi chú #' + input.id + '.' : 'Không có ghi chú nào mang mã số ' + (input && input.id) + '.';
      return 'Không có công cụ tên ' + name + '.';
    } catch {
      return 'Không đọc được kho lưu trong máy.';
    }
  }

  // Câu ngắn hiện cho người dùng trong lúc công cụ chạy.
  function describe(name, input) {
    if (name === 'search_conversations') return 'Đang tìm trong các cuộc trò chuyện cũ: ' + String((input && input.query) || '').slice(0, 80);
    if (name === 'read_conversation') {
      const title = titles.get(Number(input && input.id));
      return title ? 'Đang đọc lại: ' + title.slice(0, 70) : 'Đang đọc lại một cuộc trò chuyện cũ…';
    }
    if (name === 'save_note') return 'Đang ghi nhớ…';
    if (name === 'delete_note') return 'Đang sửa ghi chú…';
    return 'Đang xem danh sách các cuộc trò chuyện cũ…';
  }

  /* ---------- Tóm tắt tự động ----------
     Để có mục lục, mỗi cuộc trò chuyện cần một tiêu đề đúng chủ đề và vài câu tóm tắt.
     App nhờ một model nhanh, rẻ viết hộ, chạy ngầm khi người dùng rời một cuộc trò chuyện hoặc lúc mở app. */

  const SUMMARY_PROMPT = 'Bạn viết ghi chú tra cứu cho một trợ lý AI. Người dùng sẽ đưa một cuộc trò chuyện giữa họ và trợ lý. '
    + 'Hãy trả về đúng hai dòng theo mẫu sau, không thêm gì khác:\n'
    + 'Tiêu đề: <tối đa 8 từ, nêu đúng chủ đề chính>\n'
    + 'Tóm tắt: <2 đến 5 câu: bàn những chủ đề gì, đã chốt kết luận hay quyết định nào, các tên riêng, con số và từ khóa đáng nhớ>\n'
    + 'Viết bằng ngôn ngữ mà người dùng dùng trong cuộc trò chuyện. Ghi chú này để sau tìm lại cuộc trò chuyện theo nội dung, nên hãy cụ thể.';

  const api = {};                 // những gì file này đưa ra ngoài; api.onChange do app gán
  const queue = [];
  const failed = new Set();       // những cuộc đã thử và lỗi trong lần mở app này, không thử lại nữa
  let working = false;
  let spent = 0;
  let lastError = '';

  // Cuộc trò chuyện có lượt mới kể từ lần tóm tắt gần nhất.
  const isStale = (c) => c.summaryFor !== c.updatedAt;

  /** Báo rằng một cuộc trò chuyện có thể cần tóm tắt lại. Việc tóm tắt chạy ngầm, không làm người dùng phải chờ. */
  function touch(id) {
    if (id == null || failed.has(id) || queue.includes(id)) return;
    queue.push(id);
    work();
  }

  /** Lúc mở app: tóm tắt những cuộc còn thiếu, cuộc mới nhất trước. */
  async function catchUp() {
    for (const c of await others(null)) if (isStale(c)) touch(c.id);
  }

  async function work() {
    if (working) return;
    working = true;
    try {
      while (queue.length) {
        const stop = await summarize(queue.shift());
        if (stop) { queue.length = 0; break; }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } finally {
      working = false;
    }
  }

  // Tóm tắt một cuộc trò chuyện. Trả về true nếu nên dừng cả hàng chờ (chưa có key, mất mạng, hết tiền...).
  async function summarize(id) {
    const Claude = root.Claude;
    const cfg = Claude.loadCfg();
    if (!cfg.key || !cfg.memory) return true;
    if (root.navigator && root.navigator.onLine === false) return true;
    if (spent >= SUMMARY_PER_SESSION) return true;

    let c;
    let messages;
    try {
      c = await Store.getConversation(id);
      if (!c || !isStale(c)) return false;
      messages = await Store.getMessages(id);
    } catch { return true; }

    // Ghi lại "tóm tắt này ứng với lúc nào". Nếu trong lúc tóm tắt có lượt hỏi mới thì lần sau sẽ tóm tắt lại.
    const stamp = c.updatedAt;
    let transcript = messages.map((m) => who(m) + ':\n' + textOf(m, 1500)).join('\n\n');
    if (transcript.length < SUMMARY_MIN) {
      await Store.patchConversation(id, { summaryFor: stamp }).catch(() => {});
      return false;
    }
    if (transcript.length > SUMMARY_INPUT) {
      transcript = transcript.slice(0, SUMMARY_INPUT / 2) + '\n\n[…phần giữa đã lược bớt…]\n\n' + transcript.slice(-SUMMARY_INPUT / 2);
    }

    let out = '';
    try {
      spent++;
      out = await Claude.ask({
        model: SUMMARY_MODEL,
        system: SUMMARY_PROMPT,
        text: '<cuoc_tro_chuyen>\n' + transcript + '\n</cuoc_tro_chuyen>',
        maxTokens: 4000,
        effort: 'low',
      });
    } catch (e) {
      failed.add(id);
      lastError = (e && e.message) || 'lỗi không rõ';
      // Lỗi "lớn quá" chỉ là của riêng cuộc này. Các lỗi khác (sai key, hết tiền, bận) sẽ lặp lại với mọi cuộc, nên dừng.
      return !(e && e.code === 'large');
    }
    if (!out) { failed.add(id); return false; }

    const titleMatch = /^\s*(?:Tiêu đề|Title)\s*:\s*(.+)$/im.exec(out);
    const summaryMatch = /(?:Tóm tắt|Summary)\s*:\s*([\s\S]+)$/i.exec(out);
    const patch = { summary: oneLine(summaryMatch ? summaryMatch[1] : out).slice(0, 900), summaryFor: stamp };
    // Tiêu đề lúc đầu chỉ là câu hỏi đầu tiên. Thay một lần bằng tiêu đề đúng chủ đề, rồi giữ nguyên để người dùng khỏi lạ.
    if (titleMatch && !c.titled) {
      const title = oneLine(titleMatch[1]).replace(/^["'“*]+|["'”*.]+$/g, '').slice(0, 70);
      if (title) { patch.title = title; patch.titled = true; }
    }
    try { await Store.patchConversation(id, patch); } catch { return true; }
    lastError = '';
    if (api.onChange) api.onChange(id);
    return false;
  }

  /** Số liệu để hiện trong Cài đặt: có bao nhiêu cuộc trò chuyện, bao nhiêu cuộc đã có tóm tắt, lỗi gần nhất. */
  async function stats() {
    const all = await others(null);
    return { total: all.length, ready: all.filter((c) => !isStale(c)).length, working: working, lastError };
  }

  Object.assign(api, { TOOLS, kind, context, run, describe, loadNotes, addNote, removeNote, clearNotes, touch, catchUp, stats, onChange: null });
  root.Memory = api;
})(window);
