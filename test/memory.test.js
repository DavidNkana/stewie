const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMemory } = require('../src/memory');

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stewie-')), 'state.json');
}

test('records history and caps it at the configured size', () => {
  const memory = createMemory({ file: tempFile(), historySize: 3 });
  memory.record('chat', { role: 'user', text: 'one', ts: Date.now() });
  memory.record('chat', { role: 'assistant', text: 'two', ts: Date.now() });
  memory.record('chat', { role: 'user', text: 'three', ts: Date.now() });
  memory.record('chat', { role: 'user', text: 'four', ts: Date.now() });
  const history = memory.history('chat');
  assert.equal(history.length, 3);
  assert.equal(history[0].text, 'two');
});

test('processed message ids are remembered', () => {
  const memory = createMemory({ file: tempFile() });
  assert.equal(memory.isProcessed('abc'), false);
  memory.markProcessed('abc');
  assert.equal(memory.isProcessed('abc'), true);
});

test('reply counters track per-chat and global windows', () => {
  let clock = 1_000_000;
  const memory = createMemory({ file: tempFile(), now: () => clock });
  memory.noteReply('a');
  clock += 1000;
  memory.noteReply('a');
  memory.noteReply('b');
  assert.equal(memory.repliesSince('a', 0), 2);
  assert.equal(memory.totalRepliesSince(0), 3);
});

test('settings merge with defaults and persist updates', () => {
  const file = tempFile();
  const memory = createMemory({ file });
  assert.equal(memory.settings('group-1').enabled, true);
  memory.updateSettings('group-1', { enabled: true, mode: 'always' });
  const reloaded = createMemory({ file });
  assert.equal(reloaded.settings('group-1').enabled, true);
  assert.equal(reloaded.settings('group-1').mode, 'always');
});

test('retention prunes stale records on load', () => {
  const file = tempFile();
  const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(file, JSON.stringify({
    chats: { old: { id: 'old', kind: 'group', messages: [{ role: 'user', text: 'x', ts: old }], replies: [old] } },
    processed: { stale: old }
  }));
  const memory = createMemory({ file, retentionDays: 1 });
  assert.equal(memory.history('old').length, 0);
  assert.equal(memory.isProcessed('stale'), false);
});

test('state file is written with restrictive permissions', () => {
  const file = tempFile();
  const memory = createMemory({ file });
  memory.record('chat', { role: 'user', text: 'secret', ts: Date.now() });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('history retention uses ingestion time, not the sender clock', () => {
  const memory = createMemory({ file: tempFile(), retentionDays: 1 });
  const stale = Date.now() - 400 * 24 * 60 * 60 * 1000;
  memory.record('chat', { role: 'user', text: 'old clock', ts: stale });
  const history = memory.history('chat');
  assert.equal(history.length, 1);
  assert.ok(history[0].ts > stale);
  assert.equal(history[0].sourceTs, stale);
});

test('duplicate message ids are not recorded twice within a chat', () => {
  const memory = createMemory({ file: tempFile() });
  memory.record('chat', { role: 'user', messageId: 'm1', text: 'hello', senderId: '1@s.whatsapp.net' }, 'group');
  memory.record('chat', { role: 'user', messageId: 'm1', text: 'hello again', senderId: '1@s.whatsapp.net' }, 'group');
  assert.equal(memory.history('chat', 20, 'group').length, 1);
  assert.equal(memory.history('chat', 20, 'group')[0].text, 'hello');
});

test('same-sender continuation state survives reload without mixing participants', () => {
  const file = tempFile();
  const memory = createMemory({ file, now: () => 10_000 });
  memory.record('group', { role: 'assistant', text: 'Caesar was a Roman leader. How did he die?', replyToSenderIds: ['1@s.whatsapp.net'] }, 'group');
  const reloaded = createMemory({ file, now: () => 10_500 });
  assert.equal(reloaded.hasActiveConversation('group', ['1@s.whatsapp.net'], 60_000, 'group'), true);
  assert.equal(reloaded.hasActiveConversation('group', ['2@s.whatsapp.net'], 60_000, 'group'), false);
});

test('accepted inbox work is durable and recoverable after a restart', () => {
  const file = tempFile();
  const message = { chatId: 'group', messageId: 'm1', text: 'test' };
  const first = createMemory({ file, now: () => 10_000 });
  assert.equal(first.acceptMessage('key-1', message).accepted, true);
  assert.equal(first.acceptMessage('key-1', message).duplicate, true);

  const restarted = createMemory({ file, now: () => 11_000 });
  assert.equal(restarted.pendingMessages()[0].status, 'RECEIVED');
  assert.equal(restarted.claimMessage('key-1').status, 'PROCESSING');
  restarted.storeResponse('key-1', { replyText: 'answer', meta: { mandatory: true } });

  const afterGeneration = createMemory({ file, now: () => 12_000 });
  assert.equal(afterGeneration.pendingMessages()[0].status, 'RESPONSE_GENERATED');
  assert.equal(afterGeneration.pendingMessages()[0].replyText, 'answer');
  afterGeneration.completeMessage('key-1', 'SENT');
  assert.equal(afterGeneration.isProcessed('key-1'), true);
  assert.equal(afterGeneration.inboxMessage('key-1'), null);
});

test('changing the persona preserves the full conversation history', () => {
  const memory = createMemory({ file: tempFile() });
  memory.record('chat', { role: 'user', text: 'hi', ts: Date.now() });
  memory.record('chat', { role: 'assistant', text: 'old voice reply', ts: Date.now() });
  memory.record('chat', { role: 'user', text: 'more', ts: Date.now() });
  memory.updateSettings('chat', { persona: 'stewie-griffin' });
  const history = memory.history('chat');
  assert.equal(history.length, 3);
  assert.equal(history[1].text, 'old voice reply');
});

test('a persona change is recorded without deleting earlier replies', () => {
  const memory = createMemory({ file: tempFile() });
  memory.record('chat', { role: 'user', text: 'hi', ts: Date.now() });
  memory.record('chat', { role: 'assistant', text: 'old voice', ts: Date.now() });
  assert.equal(memory.applyPersona('chat', 'hitch'), true);
  const history = memory.history('chat');
  assert.equal(history.length, 2);
  assert.equal(history[1].text, 'old voice');
  assert.equal(memory.applyPersona('chat', 'hitch'), false);
});

test('the persona marker survives a reload', () => {
  const file = tempFile();
  const memory = createMemory({ file });
  memory.applyPersona('chat', 'hitch');
  const reloaded = createMemory({ file });
  assert.equal(reloaded.applyPersona('chat', 'hitch'), false);
});
