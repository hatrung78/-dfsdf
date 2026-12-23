/* Đọc file người dùng đính kèm và đổi thành thứ gửi được cho Claude.
   Mọi việc chạy ngay trong trình duyệt của máy này. File không được gửi đi đâu ngoài Claude.

   Claude nhận được ba loại: ảnh, PDF và chữ. Nên:
   - Ảnh: thu nhỏ rồi gửi.
   - PDF: gửi nguyên file.
   - File chữ (txt, csv, code...): đọc chữ ra.
   - Word (.docx), Excel (.xlsx): thực chất là file nén chứa XML. App giải nén và rút chữ ra.
   - Video: Claude không xem được video. App cắt ra một số khung hình và gửi như ảnh. Không có tiếng. */
(function (root) {
  'use strict';

  const IMAGE_EDGE = 2576;        // cạnh dài tối đa của ảnh. Đây là mức nét nhất Claude nhìn được, gửi to hơn cũng bị thu lại
  const FRAME_EDGE = 1280;        // cạnh dài tối đa của một khung hình video
  const MAX_PDF = 60 * 1024 * 1024;
  const MAX_TEXT_FILE = 50 * 1024 * 1024;
  const MAX_CHARS = 1500000;      // gần đầy sức chứa của Claude (1 triệu token) với chữ tiếng Việt

  const fail = (message) => { throw new Error(message); };
  const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || [, ''])[1].toLowerCase();

  // Đổi dữ liệu nhị phân thành chữ base64, làm từng khúc để không tràn bộ nhớ với file lớn.
  function toBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }

  function clip(text, name) {
    if (text.length <= MAX_CHARS) return text;
    return text.slice(0, MAX_CHARS) + '\n\n[App đã cắt bớt: file "' + name + '" dài quá, chỉ gửi ' + MAX_CHARS + ' ký tự đầu.]';
  }

  /* ---------- Ảnh ---------- */

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Trình duyệt không mở được ảnh này.')); };
      img.src = url;
    });
  }

  // Vẽ lên một tấm bảng (canvas) nhỏ hơn rồi xuất ra JPEG. Nền trắng để ảnh trong suốt không bị đen.
  function shrink(source, w, h, edge, quality) {
    const k = Math.min(1, edge / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * k));
    const ch = Math.max(1, Math.round(h * k));
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(source, 0, 0, cw, ch);
    const data = canvas.toDataURL('image/jpeg', quality).split(',')[1] || '';
    if (!data) fail('Không xử lý được ảnh này.');
    return { data, w: cw, h: ch };
  }

  async function readImage(file) {
    const img = await loadImage(file);
    if (!img.naturalWidth) fail('Trình duyệt không mở được ảnh này.');
    const out = shrink(img, img.naturalWidth, img.naturalHeight, IMAGE_EDGE, 0.85);
    return { kind: 'image', name: file.name || 'ảnh', mediaType: 'image/jpeg', data: out.data, w: out.w, h: out.h };
  }

  /* ---------- Video: cắt khung hình ---------- */

  const once = (target, event, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, ms);
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('error')); };
    function cleanup() { clearTimeout(timer); target.removeEventListener(event, ok); target.removeEventListener('error', bad); }
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });

  async function readVideo(file) {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    try {
      video.src = url;
      video.load();
      try { await once(video, 'loadeddata', 20000); }
      catch { fail('Trình duyệt không mở được video này. Hãy thử file MP4.'); }

      const duration = video.duration;
      if (!isFinite(duration) || duration <= 0 || !video.videoWidth) fail('Không đọc được độ dài của video này.');

      // Khoảng mỗi giây một khung, ít nhất 6 và nhiều nhất 60 khung, rải đều.
      const count = Math.max(6, Math.min(60, Math.round(duration)));
      const frames = [];
      for (let i = 0; i < count; i++) {
        const t = duration * (i + 0.5) / count;
        try {
          video.currentTime = t;
          await once(video, 'seeked', 8000);
        } catch { continue; }
        const out = shrink(video, video.videoWidth, video.videoHeight, FRAME_EDGE, 0.8);
        frames.push({ t: Math.round(t * 10) / 10, data: out.data });
      }
      if (!frames.length) fail('Không cắt được khung hình nào từ video này.');
      return { kind: 'video', name: file.name || 'video', duration: Math.round(duration * 10) / 10, frames };
    } finally {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    }
  }

  /* ---------- Giải nén file .docx và .xlsx (định dạng ZIP) ---------- */

  async function unzip(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    // Mục lục nằm ở cuối file. Tìm dấu hiệu kết thúc mục lục từ cuối ngược lên.
    let end = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 66000); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) fail('File hỏng hoặc không đúng định dạng.');
    const total = view.getUint16(end + 10, true);
    let p = view.getUint32(end + 16, true);
    const decoder = new TextDecoder();
    const entries = new Map();
    for (let n = 0; n < total; n++) {
      if (p + 46 > buffer.byteLength || view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const size = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const offset = view.getUint32(p + 42, true);
      const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      entries.set(name, { method, size, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }

    async function read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const o = e.offset;
      if (view.getUint32(o, true) !== 0x04034b50) fail('File hỏng hoặc không đúng định dạng.');
      const start = o + 30 + view.getUint16(o + 26, true) + view.getUint16(o + 28, true);
      const packed = bytes.subarray(start, start + e.size);
      if (e.method === 0) return decoder.decode(packed);
      if (e.method !== 8) fail('File dùng kiểu nén mà app chưa đọc được.');
      if (typeof DecompressionStream === 'undefined') fail('Trình duyệt này cũ quá, chưa đọc được file Word và Excel. Hãy lưu file thành PDF rồi gửi.');
      const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).text();
    }
    return { names: Array.from(entries.keys()), read };
  }

  const parseXml = (text) => new DOMParser().parseFromString(text, 'application/xml');
  // Tên thẻ trong file Office có tiền tố (w:p, w:t...). localName là phần sau dấu hai chấm.
  const kids = (node, name) => Array.from(node.children).filter((c) => c.localName === name);

  /* ---------- Word ---------- */

  function paragraphText(p) {
    let out = '';
    const walk = (node) => {
      for (const c of node.children) {
        if (c.localName === 't') out += c.textContent;
        else if (c.localName === 'tab') out += '\t';
        else if (c.localName === 'br' || c.localName === 'cr') out += '\n';
        else walk(c);
      }
    };
    walk(p);
    return out;
  }

  function wordBlocks(container, lines) {
    for (const node of container.children) {
      if (node.localName === 'p') lines.push(paragraphText(node));
      else if (node.localName === 'tbl') {
        for (const row of kids(node, 'tr')) {
          const cells = kids(row, 'tc').map((cell) => { const inner = []; wordBlocks(cell, inner); return inner.join(' ').trim(); });
          lines.push('| ' + cells.join(' | ') + ' |');
        }
        lines.push('');
      } else if (node.children.length) wordBlocks(node, lines);
    }
  }

  async function readDocx(file) {
    const zip = await unzip(await file.arrayBuffer());
    const xml = await zip.read('word/document.xml');
    if (!xml) fail('Không tìm thấy nội dung trong file Word này.');
    const body = parseXml(xml).getElementsByTagNameNS('*', 'body')[0];
    if (!body) fail('Không đọc được nội dung file Word này.');
    const lines = [];
    wordBlocks(body, lines);
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) fail('File Word này không có chữ (có thể chỉ có ảnh). Hãy lưu thành PDF rồi gửi.');
    return { kind: 'text', name: file.name, text: clip(text, file.name), note: 'chữ rút từ file Word, không kèm ảnh' };
  }

  /* ---------- Excel ---------- */

  // Đổi tên cột kiểu "B", "AA" thành số thứ tự bắt đầu từ 0.
  function columnIndex(ref) {
    const letters = (/^[A-Z]+/i.exec(ref || '') || [''])[0].toUpperCase();
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  async function readXlsx(file) {
    const zip = await unzip(await file.arrayBuffer());
    const workbookXml = await zip.read('xl/workbook.xml');
    if (!workbookXml) fail('Không tìm thấy nội dung trong file Excel này.');

    // Excel cất các chuỗi chữ ở một file riêng, ô chỉ ghi số thứ tự của chuỗi.
    const shared = [];
    const sharedXml = await zip.read('xl/sharedStrings.xml');
    if (sharedXml) {
      for (const si of parseXml(sharedXml).getElementsByTagNameNS('*', 'si')) {
        let s = '';
        for (const t of si.getElementsByTagNameNS('*', 't')) {
          if (t.parentNode.localName !== 'rPh') s += t.textContent;
        }
        shared.push(s);
      }
    }

    // Bảng nối: mã của trang tính -> file chứa trang tính đó.
    const targets = {};
    const relsXml = await zip.read('xl/_rels/workbook.xml.rels');
    if (relsXml) {
      for (const r of parseXml(relsXml).getElementsByTagNameNS('*', 'Relationship')) {
        targets[r.getAttribute('Id')] = r.getAttribute('Target');
      }
    }

    const out = [];
    const sheets = Array.from(parseXml(workbookXml).getElementsByTagNameNS('*', 'sheet'));
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i];
      const rid = sheet.getAttribute('r:id') || sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      let target = targets[rid] || ('worksheets/sheet' + (i + 1) + '.xml');
      target = target.replace(/^\/?xl\//, '').replace(/^\//, '');
      const xml = await zip.read('xl/' + target);
      if (!xml) continue;

      const rows = [];
      for (const row of parseXml(xml).getElementsByTagNameNS('*', 'row')) {
        const cells = [];
        let next = 0;
        for (const c of kids(row, 'c')) {
          const ref = c.getAttribute('r');
          const col = ref ? columnIndex(ref) : next;
          next = col + 1;
          const type = c.getAttribute('t');
          const v = kids(c, 'v')[0];
          let value = '';
          if (type === 's') value = shared[Number(v && v.textContent)] || '';
          else if (type === 'inlineStr') value = Array.from(c.getElementsByTagNameNS('*', 't')).map((t) => t.textContent).join('');
          else if (type === 'b') value = v && v.textContent === '1' ? 'TRUE' : 'FALSE';
          else value = v ? v.textContent : '';
          cells[col] = value.replace(/[\t\r\n]+/g, ' ');
        }
        for (let k = 0; k < cells.length; k++) if (cells[k] == null) cells[k] = '';
        if (cells.some((x) => x !== '')) rows.push(cells.join('\t'));
      }
      out.push('### Trang tính: ' + (sheet.getAttribute('name') || ('Sheet' + (i + 1))) + '\n' + (rows.length ? rows.join('\n') : '(trống)'));
    }
    if (!out.length) fail('Không đọc được trang tính nào trong file Excel này.');
    return {
      kind: 'text', name: file.name, text: clip(out.join('\n\n'), file.name),
      note: 'số liệu rút từ file Excel, các cột cách nhau bằng dấu tab, ngày tháng có thể hiện dưới dạng số',
    };
  }

  /* ---------- PDF và file chữ ---------- */

  async function readPdf(file) {
    if (file.size > MAX_PDF) fail('File PDF lớn hơn 60 MB. Hãy tách nhỏ rồi gửi.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (String.fromCharCode.apply(null, bytes.subarray(0, 5)) !== '%PDF-') fail('File này không phải PDF thật.');
    return { kind: 'pdf', name: file.name || 'file.pdf', data: toBase64(bytes), size: file.size };
  }

  async function readText(file) {
    if (file.size > MAX_TEXT_FILE) fail('File lớn quá (trên 50 MB).');
    const text = await file.text();
    // File nhị phân (không phải chữ) khi đọc như chữ sẽ có ký tự rỗng hoặc rất nhiều ký tự hỏng.
    const sample = text.slice(0, 4000);
    const broken = (sample.match(/[\u0000\uFFFD]/g) || []).length;
    if (sample.indexOf('\u0000') !== -1 || broken > sample.length / 20) fail('App chưa đọc được loại file này. Hãy lưu thành PDF hoặc file chữ rồi gửi.');
    if (!text.trim()) fail('File này trống.');
    return { kind: 'text', name: file.name || 'file', text: clip(text, file.name) };
  }

  /** Đọc một file người dùng chọn. Trả về một "đính kèm" để hiện và để gửi. Lỗi thì ném Error có câu tiếng Việt. */
  async function read(file) {
    const type = (file.type || '').toLowerCase();
    const e = ext(file.name);
    if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp'].includes(e)) return readImage(file);
    if (type.startsWith('video/') || ['mp4', 'mov', 'm4v', 'webm'].includes(e)) return readVideo(file);
    if (type.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'aac', 'ogg'].includes(e)) fail('Claude không nghe được âm thanh.');
    if (type === 'application/pdf' || e === 'pdf') return readPdf(file);
    if (e === 'docx') return readDocx(file);
    if (e === 'xlsx') return readXlsx(file);
    if (['doc', 'xls', 'ppt', 'pptx'].includes(e)) fail('App chưa đọc được file .' + e + '. Hãy lưu thành PDF rồi gửi.');
    return readText(file);
  }

  // Câu ngắn mô tả một đính kèm, dùng trên các nhãn trong giao diện.
  function label(a) {
    if (a.kind === 'video') return a.name + ' · ' + a.frames.length + ' khung hình, không tiếng';
    if (a.kind === 'pdf') return a.name + ' · PDF';
    return a.name;
  }

  root.Files = { read, label };
})(window);
