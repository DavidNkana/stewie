const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SETTINGS = {
  enabled: true,
  contextMessages: null,
  context: null,
  publicContext: null,
  personaUsed: null,
  mode: null,
  persona: null,
  probability: null,
  name: null,
  lastLimitNoticeAt: 0
};

/**
 * Rolling per-chat memory plus reply accounting.
 * State lives in a single JSON file (0600) and is pruned by retention.
 */
function createMemory(options = {}) {
  const file = options.file || 'data/state.json';
  const retentionDays = options.retentionDays ?? 7;
  const historySize = options.historySize ?? 20;
  const now = options.now || (() => Date.now());

  const state = readState();

  function readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        chats: parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
        processed: parsed.processed && typeof parsed.processed === 'object' ? parsed.processed : {},
        inbox: parsed.inbox && typeof parsed.inbox === 'object' ? parsed.inbox : {}
      };
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('state read failed:', error.message);
      return { chats: {}, processed: {}, inbox: {} };
    }
  }

  try {
    fs.chmodSync(file, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('state permissions could not be secured:', error.code || 'permission_error');
  }

  function cutoff() {
    return now() - Math.max(0, retentionDays) * 24 * 60 * 60 * 1000;
  }

  function prune(recovering = false) {
    const limit = cutoff();
    for (const [id, chat] of Object.entries(state.chats)) {
      chat.messages = (chat.messages || []).filter(entry => Number(entry.ts) >= limit);
      chat.replies = (chat.replies || []).filter(ts => Number(ts) >= limit);
      // Never drop a chat the operator configured explicitly, even if it has no traffic.
      if (!chat.messages.length && !(chat.replies || []).length && !chat.configured && !chat.personaUsed) delete state.chats[id];
    }
    for (const [id, ts] of Object.entries(state.processed)) {
      const processedAt = typeof ts === 'number' ? ts : Number(ts?.at || ts?.completedAt || 0);
      if (processedAt < limit) delete state.processed[id];
    }
    for (const [id, entry] of Object.entries(state.inbox)) {
      if (Number(entry.acceptedAt || 0) < limit) {
        delete state.inbox[id];
        state.processed[id] = { status: 'expired', at: now() };
        continue;
      }
      // Recover only during startup; a normal save must not reset active work.
      if (recovering && entry.status === 'PROCESSING') entry.status = entry.replyText ? 'RESPONSE_GENERATED' : 'RECEIVED';
      if (recovering && entry.status === 'SENDING') entry.status = 'RECONCILE';
    }
  }

  function save() {
    prune();
    const dir = path.dirname(path.resolve(file));
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  // Expired records are dropped as soon as the state is loaded, not only on save.
  prune(true);

  function chat(id, kind = 'dm') {
    if (!state.chats[id]) {
      state.chats[id] = { id, kind, ...DEFAULT_SETTINGS, messages: [], replies: [], lastReplyAt: 0 };
    }
    if (kind && state.chats[id].kind !== kind) state.chats[id].kind = kind;
    return state.chats[id];
  }

  return {
    get file() {
      return file;
    },
    save,
    chat,
    chats() {
      return Object.values(state.chats);
    },
    settings(id, kind) {
      const record = chat(id, kind);
      return { ...DEFAULT_SETTINGS, ...record };
    },
    updateSettings(id, patch, kind) {
      const record = chat(id, kind);
      const personaChanged = patch.persona !== undefined && patch.persona !== record.persona;
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (patch[key] !== undefined) record[key] = patch[key];
      }
      if (personaChanged) record.personaChangedAt = now();
      record.configured = true;
      save();
      return this.settings(id, kind);
    },
    /** Tracks voice changes without deleting historical replies. */
    applyPersona(id, personaKey, kind) {
      const record = chat(id, kind);
      if (record.personaUsed === personaKey) return false;
      record.personaUsed = personaKey;
      record.personaChangedAt = now();
      save();
      return true;
    },
    record(id, entry, kind) {
      const record = chat(id, kind);
      if (entry.messageId && (record.messages || []).some(existing => existing.messageId === entry.messageId)) {
        return record.messages.find(existing => existing.messageId === entry.messageId);
      }
      // Retention is measured from when we ingested the message, not from the
      // sender's clock, so a skewed or replayed timestamp cannot wipe history.
      const stored = { ...entry, ts: now() };
      if (entry.sourceTs === undefined && entry.ts !== undefined) stored.sourceTs = entry.ts;
      record.messages = [...(record.messages || []), stored].slice(-historySize);
      save();
    },
    history(id, limit = historySize, kind) {
      const record = chat(id, kind);
      return (record.messages || []).slice(-limit);
    },
    hasActiveConversation(id, senderIds, windowMs = 15 * 60 * 1000, kind, incomingText = '') {
      const ids = new Set((Array.isArray(senderIds) ? senderIds : [senderIds]).filter(Boolean).map(String));
      if (!ids.size) return false;
      const record = chat(id, kind);
      const lastReply = [...(record.messages || [])].reverse().find(entry =>
        entry.role === 'assistant'
        && Array.isArray(entry.replyToSenderIds)
        && entry.replyToSenderIds.some(value => ids.has(String(value)))
      );
      if (!lastReply || now() - Number(lastReply.ts || 0) > windowMs) return false;
      const text = String(incomingText || '').trim().toLowerCase();
      if (/^(new topic|different question|separate question|switch(ing)? topics?|unrelated( question)?|another subject)\b/i.test(text)) return false;
      const followup = /^(and\b|but\b|then\b|how\b|why\b|who\b|when\b|where\b|which\b|what about\b|what if\b|the other\b|it\b|that\b|he\b|she\b|they\b|again\b|no\b|not exactly\b|actually\b|\d)/i.test(text);
      const botAskedQuestion = String(lastReply.text || '').includes('?');
      return botAskedQuestion || followup;
    },
    isBotMessage(id, messageId, kind) {
      if (!messageId) return false;
      const record = chat(id, kind);
      return (record.messages || []).some(entry => entry.role === 'assistant' && entry.messageId === messageId);
    },
    isProcessed(messageId) {
      return Boolean(messageId && (state.processed[messageId] || state.inbox[messageId]));
    },
    markProcessed(messageId) {
      if (!messageId) return;
      state.processed[messageId] = now();
      delete state.inbox[messageId];
      save();
    },
    acceptMessage(messageId, message, maxPending = 500) {
      if (!messageId) throw new Error('message queue needs an idempotency key');
      if (state.processed[messageId] || state.inbox[messageId]) return { accepted: false, duplicate: true };
      if (Object.keys(state.inbox).length >= maxPending) throw new Error('inbound queue is full');
      state.inbox[messageId] = {
        message,
        status: 'RECEIVED',
        attempts: 0,
        acceptedAt: now(),
        updatedAt: now()
      };
      save();
      return { accepted: true, duplicate: false };
    },
    inboxMessage(messageId) {
      const entry = state.inbox[messageId];
      return entry ? { ...entry } : null;
    },
    pendingMessages() {
      return Object.entries(state.inbox)
        .filter(([, entry]) => ['RECEIVED', 'RETRY_PENDING', 'RESPONSE_GENERATED', 'RECONCILE'].includes(entry.status))
        .sort((a, b) => Number(a[1].acceptedAt) - Number(b[1].acceptedAt))
        .map(([id, entry]) => ({ id, ...entry }));
    },
    claimMessage(messageId) {
      const entry = state.inbox[messageId];
      if (!entry || !['RECEIVED', 'RETRY_PENDING', 'RESPONSE_GENERATED', 'RECONCILE'].includes(entry.status)) return null;
      entry.status = entry.status === 'RECONCILE' ? 'RECONCILE' : 'PROCESSING';
      entry.attempts = Number(entry.attempts || 0) + 1;
      entry.updatedAt = now();
      save();
      return { ...entry };
    },
    storeResponse(messageId, response) {
      const entry = state.inbox[messageId];
      if (!entry) return false;
      entry.replyText = String(response.replyText || '');
      entry.responseMeta = response.meta || {};
      entry.status = 'RESPONSE_GENERATED';
      entry.updatedAt = now();
      save();
      return true;
    },
    setInboxStatus(messageId, status, extra = {}) {
      const entry = state.inbox[messageId];
      if (!entry) return false;
      entry.status = status;
      entry.updatedAt = now();
      Object.assign(entry, extra);
      save();
      return true;
    },
    retryMessage(messageId, { stage = 'PROCESS', errorCode = 'unknown', delayMs = 1000 } = {}) {
      const entry = state.inbox[messageId];
      if (!entry) return false;
      entry.status = 'RETRY_PENDING';
      entry.retryStage = stage;
      entry.lastErrorCode = String(errorCode).slice(0, 80);
      entry.nextAttemptAt = now() + Math.max(0, delayMs);
      entry.updatedAt = now();
      save();
      return true;
    },
    completeMessage(messageId, status, reason = null) {
      if (!messageId) return false;
      delete state.inbox[messageId];
      state.processed[messageId] = { status, reason, at: now() };
      save();
      return true;
    },
    noteReply(id, kind) {
      const record = chat(id, kind);
      record.lastReplyAt = now();
      record.replies = [...(record.replies || []), record.lastReplyAt];
      save();
    },
    lastReplyAt(id, kind) {
      return chat(id, kind).lastReplyAt || 0;
    },
    repliesSince(id, since, kind) {
      return (chat(id, kind).replies || []).filter(ts => Number(ts) >= since).length;
    },
    totalRepliesSince(since) {
      let total = 0;
      for (const record of Object.values(state.chats)) {
        total += (record.replies || []).filter(ts => Number(ts) >= since).length;
      }
      return total;
    }
  };
}

module.exports = { createMemory, DEFAULT_SETTINGS };
