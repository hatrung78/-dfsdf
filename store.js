/* Kho lưu các cuộc trò chuyện, nằm ngay trong trình duyệt của máy này (IndexedDB).
   Không có máy chủ nào giữ dữ liệu. Xóa dữ liệu trang web trong trình duyệt là mất hết.
   File này chỉ lo việc đọc và ghi. Nó không vẽ giao diện và không biết gì về API key. */
(function (root) {
  'use strict';

  const DB_NAME = 'chat-claude';
  const DB_VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      // Chạy một lần khi kho chưa có: tạo hai "bảng".
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('conversations', { keyPath: 'id', autoIncrement: true });
        const messages = db.createObjectStore('messages', { keyPath: 'id', autoIncrement: true });
        // Chỉ mục để lấy nhanh mọi tin nhắn của một cuộc trò chuyện.
        messages.createIndex('byConversation', 'conversationId');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  // Đổi một yêu cầu của IndexedDB thành Promise để dùng được với await.
  const wait = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Giao dịch bị hủy'));
  });

  async function listConversations() {
    const db = await open();
    const all = await wait(db.transaction('conversations').objectStore('conversations').getAll());
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function getConversation(id) {
    const db = await open();
    return (await wait(db.transaction('conversations').objectStore('conversations').get(id))) || null;
  }

  async function getMessages(conversationId) {
    const db = await open();
    const index = db.transaction('messages').objectStore('messages').index('byConversation');
    const all = await wait(index.getAll(conversationId));
    return all.sort((a, b) => a.id - b.id);
  }

  /** Xem lần lượt từng tin nhắn của mọi cuộc trò chuyện, gọi fn cho mỗi cái. Dùng cho việc tìm trong lịch sử.
      Đi từng cái một chứ không nạp hết cùng lúc, vì tin nhắn có thể kèm ảnh và file rất nặng. */
  async function eachMessage(fn) {
    const db = await open();
    await new Promise((resolve, reject) => {
      const req = db.transaction('messages').objectStore('messages').openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve();
        try { fn(cursor.value); } catch (e) { return reject(e); }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  /** Sửa vài mục của một cuộc trò chuyện (ví dụ thêm bản tóm tắt), giữ nguyên các mục khác. Cuộc trò chuyện đã bị xóa thì bỏ qua. */
  async function patchConversation(id, patch) {
    const db = await open();
    const tx = db.transaction('conversations', 'readwrite');
    const conversations = tx.objectStore('conversations');
    const current = await wait(conversations.get(id));
    if (current) conversations.put(Object.assign(current, patch));
    await done(tx);
  }

  /** Lưu một lượt hỏi đáp (user: câu hỏi kèm đính kèm, assistant: câu trả lời). Chưa có cuộc trò chuyện (conversationId = null) thì tạo mới. Trả về mã cuộc trò chuyện. */
  async function saveTurn(conversationId, title, model, user, assistant) {
    const db = await open();
    const tx = db.transaction(['conversations', 'messages'], 'readwrite');
    const conversations = tx.objectStore('conversations');
    const messages = tx.objectStore('messages');
    const now = Date.now();

    let id = conversationId;
    if (id == null) {
      id = await wait(conversations.add({ title, model, createdAt: now, updatedAt: now }));
    } else {
      const current = await wait(conversations.get(id));
      if (current) await wait(conversations.put(Object.assign(current, { model, updatedAt: now })));
    }

    // user: { content, attachments }. Ảnh và file đính kèm được lưu cùng tin nhắn, vì lượt hỏi sau phải gửi lại chúng.
    const userRecord = { conversationId: id, role: 'user', content: user.content, createdAt: now };
    if (user.attachments && user.attachments.length) userRecord.attachments = user.attachments;
    messages.add(userRecord);
    messages.add(Object.assign({ conversationId: id, role: 'assistant', createdAt: now }, assistant));
    await done(tx);
    return id;
  }

  async function deleteConversation(id) {
    const db = await open();
    const tx = db.transaction(['conversations', 'messages'], 'readwrite');
    tx.objectStore('conversations').delete(id);
    const index = tx.objectStore('messages').index('byConversation');
    const keys = await wait(index.getAllKeys(id));
    for (const key of keys) tx.objectStore('messages').delete(key);
    await done(tx);
  }

  async function clearAll() {
    const db = await open();
    const tx = db.transaction(['conversations', 'messages'], 'readwrite');
    tx.objectStore('conversations').clear();
    tx.objectStore('messages').clear();
    await done(tx);
  }

  root.Store = { listConversations, getConversation, getMessages, eachMessage, patchConversation, saveTurn, deleteConversation, clearAll };
})(window);
