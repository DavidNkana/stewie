const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createHandler } = require('../src/server');
const { createMemory } = require('../src/memory');
const { createPolicy } = require('../src/policy');
const { buildConfig, validateConfig } = require('../src/config');

const WEBHOOK_TOKEN = 'webhook-secret';
const ADMIN_TOKEN = 'admin-secret';

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stewie-')), 'state.json');
}

function build({ reply = 'sure thing', prefetch, chat } = {}) {
  const config = {
    ...buildConfig({
      STEWIE_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
      STEWIE_ADMIN_TOKEN: ADMIN_TOKEN,
      STEWIE_QR_LINK_TOKEN: 'qr-link-secret',
      STEWIE_BOT_NAME: 'Hector',
      STEWIE_BOT_ALIASES: 'Stewie',
      STEWIE_BOT_NUMBER: '+15550000002',
      STEWIE_NAAZEEM_NUMBER: '+15550000003',
      STEWIE_DAVID_NUMBER: '+15550000004',
      STEWIE_ADMIN_NUMBERS: '+15550000003,+15550000004',
      STEWIE_INTERNAL_GROUP_IDS: '120363000000000000@g.us'
    }),
    webhookToken: WEBHOOK_TOKEN,
    adminToken: ADMIN_TOKEN
  };
  const memory = createMemory({ file: tempFile() });
  const sent = [];
  const prompts = [];
  const builtMessages = [];
  const logs = [];
  const evolution = {
    sendText: async (to, text) => { sent.push({ to, text }); return { ok: true }; },
    groupInfo: async () => ({ subject: 'Test Group' }),
    fetchGroups: async () => [{ id: '120363000000000000@g.us', subject: 'Existing Group' }],
    qr: async () => ({ code: 'qr-code', pairingCode: '12345678', base64: 'data:image/png;base64,AAAA' })
  };
  const brain = {
    generate: async () => reply,
    complete: async () => 'ok',
    buildMessages: input => {
      const { systemPrompt } = input;
      prompts.push(systemPrompt);
      builtMessages.push(input);
      return [{ role: 'user', content: 'test' }];
    },
    chat: chat || (async () => ({ content: reply, toolCalls: [] }))
  };
  const tools = { schemas: [], selectSchemas: () => [], execute: async () => ({ ok: true, result: null }), has: () => false };
  const policy = createPolicy(config);
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level, (event, data) => logs.push({ level, event, data })]));
  const handler = createHandler({ config, evolution, memory, policy, brain, tools, logger, prefetch });
  return { handler, memory, sent, prompts, builtMessages, logs, config, evolution, brain, tools };
}

function request(handler, method, url, body = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler).listen(0, () => {
      const req = http.request({ port: server.address().port, method, path: url, headers }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: data, headers: res.headers }); });
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  });
}

function webhookPayload(text, { id = 'm1', jid = '120363000000000000@g.us', participant = '15550000001@s.whatsapp.net', pushName = 'Fixture User', contextInfo, message, fromMe = false } = {}) {
  return JSON.stringify({
    event: 'MESSAGES_UPSERT',
    instance: 'stewie',
    data: {
      key: { remoteJid: jid, fromMe, id, participant },
      pushName,
      messageTimestamp: Date.now(),
      message: message || { conversation: text },
      ...(contextInfo ? { contextInfo } : {})
    }
  });
}

async function settle(ms = 250) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

test('webhook rejects a wrong token', async () => {
  const { handler } = build();
  const result = await request(handler, 'POST', '/webhook/nope', webhookPayload('hi'));
  assert.equal(result.status, 401);
});

test('webhook rejects malformed json with 400', async () => {
  const { handler } = build();
  const result = await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, '{not json');
  assert.equal(result.status, 400);
});

test('a mentioned group message produces one reply', async () => {
  const { handler, sent, prompts } = build();
  const result = await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie are you there?'));
  assert.equal(result.status, 200);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '120363000000000000@g.us');
  assert.equal(sent[0].text, 'sure thing');
  assert.match(prompts[0], /SOCIAL mode/);
  assert.doesNotMatch(prompts[0], /internal team group ids/);
});

test('Hector mentions are answered in new groups without per-group setup', async () => {
  const app = build();
  const groups = [
    '120363000000000000@g.us',
    '120363000000000001@g.us',
    '120363000000000002@g.us'
  ];
  for (const [index, jid] of groups.entries()) {
    await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Hector, can you check this?', {
      id: `new-group-mention-${index}`,
      jid
    }));
    await settle();
  }
  assert.deepEqual(app.sent.map(item => item.to), groups);
});

test('a mandatory Hector mention is retried if the response provider fails once', async () => {
  let calls = 0;
  const app = build({
    chat: async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient model failure');
      return { content: 'I am here.', toolCalls: [] };
    }
  });
  app.config.maxMessageAttempts = 2;
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Hector, are you there?', {
    id: 'transient-mention-failure'
  }));
  await new Promise(resolve => setTimeout(resolve, 1250));
  assert.equal(calls, 2);
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].text, 'I am here.');
});

test('duplicate deliveries of the same message id reply once', async () => {
  const { handler, sent } = build();
  const payload = webhookPayload('stewie ping', { id: 'dup-1' });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, payload);
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, payload);
  await settle();
  assert.equal(sent.length, 1);
});

test('our own outbound messages never trigger a reply', async () => {
  const { handler, sent } = build();
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie ping', { id: 'own-1', fromMe: true }));
  await settle();
  assert.equal(sent.length, 0);
});

test('a group can be switched off explicitly', async () => {
  const { handler, sent, memory } = build();
  memory.updateSettings('120363000000000000@g.us', { enabled: false });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie ping', { id: 'off-1' }));
  await settle();
  assert.equal(sent.length, 0);
  memory.updateSettings('120363000000000000@g.us', { enabled: true });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie ping again', { id: 'off-2' }));
  await settle();
  assert.equal(sent.length, 1);
});

test('direct chats reply without needing a group to be enabled', async () => {
  const { handler, sent } = build();
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('hello there', { id: 'dm-1', jid: '15550000001@s.whatsapp.net' }));
  await settle();
  assert.equal(sent.length, 1);
});

test('David is recognized only by his exact sender JID and never receives a royal title', async () => {
  const valid = build();
  await request(valid.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('hello', {
    id: 'david-valid',
    jid: '15550000004@s.whatsapp.net'
  }));
  await settle();
  assert.match(valid.prompts[0], /speaking to David/);
  assert.match(valid.prompts[0], /do not address him with royal titles/);
  assert.doesNotMatch(valid.prompts[0], /Your Majesty|King David/);

  const malformed = build();
  await request(malformed.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie hello', {
    id: 'david-invalid',
    participant: '15550000004@evil.example'
  }));
  await settle();
  assert.doesNotMatch(malformed.prompts[0], /speaking to David|Your Majesty|King David/);
});

test('native mention and quoted reply engage Hector without typed aliases', async () => {
  const app = build({ reply: 'Who do you mean?' });
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Who was Julius Caesar?', {
    id: 'native-mention',
    contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'] }
  }));
  await settle();
  assert.equal(app.sent.length, 1);
  assert.deepEqual(app.builtMessages[0].message.mentionedJids, ['15550000002@s.whatsapp.net']);
  assert.equal(app.builtMessages[0].history.some(entry => entry.messageId === 'native-mention'), false);

  const previousReply = app.memory.history('120363000000000000@g.us', 20, 'group').find(entry => entry.role === 'assistant');
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('How did he die?', {
    id: 'quoted-followup',
    contextInfo: {
      stanzaId: previousReply.messageId,
      participant: '15550000002@s.whatsapp.net',
      quotedMessage: { conversation: 'Who do you mean?' }
    }
  }));
  await settle();
  assert.equal(app.sent.length, 2);
  assert.equal(app.builtMessages[1].message.quoted.isBotMessage, true);
  assert.equal(app.builtMessages[1].history.some(entry => entry.messageId === 'quoted-followup'), false);
});

test('PDF attachment text is prefetched into the model context', async () => {
  let prefetchedUrl = null;
  const app = build({
    prefetch: async ({ message }) => {
      prefetchedUrl = message.document?.url || null;
      return 'Extracted document fact: the delivery date is 12 March.';
    }
  });
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Summarize this document', {
    id: 'pdf-attachment',
    jid: '15550000001@s.whatsapp.net',
    message: {
      documentMessage: {
        url: 'https://files.example/brief.pdf',
        mimetype: 'application/pdf',
        fileName: 'brief.pdf',
        caption: 'Summarize this document'
      }
    }
  }));
  await settle();
  assert.equal(prefetchedUrl, 'https://files.example/brief.pdf');
  assert.match(app.prompts[0], /Reference material from this message/);
  assert.match(app.prompts[0], /delivery date is 12 March/);
});

test('messages accepted before a batch persistence failure are still scheduled', async () => {
  const app = build();
  app.config.maxInboxPending = 1;
  const first = JSON.parse(webhookPayload('Hector, first message', { id: 'batch-first' }));
  const second = structuredClone(first.data);
  second.key.id = 'batch-second';
  second.message = { conversation: 'Hector, second message' };
  const batch = JSON.stringify({ ...first, data: [first.data, second] });

  const failedBatch = await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, batch);
  assert.equal(failedBatch.status, 503);
  await settle();
  assert.equal(app.sent.length, 1);

  const retry = await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, batch);
  assert.equal(retry.status, 200);
  await settle();
  assert.equal(app.sent.length, 2);
});

test('same speaker can continue a question thread without repeating Hector', async () => {
  const app = build({ reply: 'What is your budget?' });
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('I need a booking app', {
    id: 'budget-question',
    contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'] }
  }));
  await settle();
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('R150,000', { id: 'budget-answer' }));
  await settle();
  assert.equal(app.sent.length, 2);
  assert.equal(app.builtMessages[1].message.text, 'R150,000');
  assert.equal(app.builtMessages[1].history.some(entry => entry.messageId === 'budget-answer'), false);
});

test('another participant does not inherit someone else’s active thread', async () => {
  const app = build({ reply: 'What budget are you considering?' });
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('I need an app', {
    id: 'first-speaker',
    participant: '15550000001@s.whatsapp.net',
    contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'] }
  }));
  await settle();
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('R150,000', {
    id: 'second-speaker',
    participant: '15550000009@s.whatsapp.net'
  }));
  await settle();
  assert.equal(app.sent.length, 1);
});

test('mandatory replies cannot be silenced by the model token', async () => {
  const app = build({ reply: '[SILENT]' });
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Hector, what is 2+2?', {
    id: 'mandatory-silent',
    contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'] }
  }));
  await settle();
  assert.equal(app.sent.length, 1);
  assert.doesNotMatch(app.sent[0].text, /^\[SILENT\]$/i);
});

test('model HTTP failures log only a safe status code and still send a fallback', async () => {
  const app = build();
  app.config.maxMessageAttempts = 1;
  app.brain.chat = async () => {
    const error = new Error('provider response body must not be logged');
    error.status = 400;
    throw error;
  };

  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('Hector, are you there?', {
    id: 'safe-provider-error'
  }));
  await settle();

  const failure = app.logs.find(entry => entry.event === 'brain_failed');
  assert.equal(failure.data.code, 'http_400');
  assert.equal(JSON.stringify(failure).includes('provider response body'), false);
  assert.equal(app.sent.length, 1);
  assert.match(app.sent[0].text, /response service is having trouble/);
});

test('admin routes require the bearer token', async () => {
  const { handler } = build();
  assert.equal((await request(handler, 'GET', '/admin/groups')).status, 401);
  const ok = await request(handler, 'GET', '/admin/groups', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(ok.status, 200);
});

test('admin can enable a group and list chats', async () => {
  const { handler } = build();
  const update = await request(
    handler,
    'POST',
    '/admin/groups/120363000000000000@g.us',
    JSON.stringify({ enabled: true, mode: 'always' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(update.status, 200);
  assert.match(update.body, /"enabled":true/);
  const list = await request(handler, 'GET', '/admin/groups', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.match(list.body, /120363000000000000@g\.us/);
});

test('admin rejects invalid mode and probability', async () => {
  const { handler } = build();
  const badMode = await request(handler, 'POST', '/admin/groups/x', JSON.stringify({ mode: 'chaos' }), { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(badMode.status, 400);
  const badProbability = await request(handler, 'POST', '/admin/groups/x', JSON.stringify({ probability: 4 }), { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(badProbability.status, 400);
});

test('qr endpoint requires the admin token and can return a png', async () => {
  const { handler } = build();
  assert.equal((await request(handler, 'GET', '/qr/' + ADMIN_TOKEN)).status, 200);
  assert.equal((await request(handler, 'GET', '/qr.png/' + ADMIN_TOKEN)).status, 200);
  assert.equal((await request(handler, 'GET', '/qr.png/wrong')).status, 401);
});

test('temporary pairing QR token is read-only and does not grant admin access', async () => {
  const { handler } = build();
  const result = await request(handler, 'GET', '/pair.png/qr-link-secret');
  assert.equal(result.status, 200);
  assert.match(result.headers['content-type'], /image\/png/);
  assert.equal(result.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  assert.equal((await request(handler, 'GET', '/pair.png/wrong')).status, 401);
  assert.equal((await request(handler, 'GET', '/admin/groups', '', {
    authorization: 'Bearer qr-link-secret'
  })).status, 401);
});

test('temporary pairing page refreshes its QR and remains read-only', async () => {
  const { handler } = build();
  const result = await request(handler, 'GET', '/pair/qr-link-secret');
  assert.equal(result.status, 200);
  assert.match(result.headers['content-type'], /text\/html/);
  assert.equal(result.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  assert.equal(result.headers['referrer-policy'], 'no-referrer');
  assert.match(result.body, /setInterval\(refreshQr,8000\)/);
  assert.match(result.body, /\/pair\.png\//);
  assert.equal((await request(handler, 'GET', '/pair/wrong')).status, 401);
  assert.equal((await request(handler, 'GET', '/admin/groups', '', {
    authorization: 'Bearer qr-link-secret'
  })).status, 401);
});

test('configuration rejects reusing the admin token as the QR link token', () => {
  const config = buildConfig({
    EVOLUTION_API_KEY: 'evolution-secret',
    STEWIE_WEBHOOK_TOKEN: 'webhook-secret',
    STEWIE_ADMIN_TOKEN: 'same-secret',
    STEWIE_QR_LINK_TOKEN: 'same-secret',
    STEWIE_MODEL_API_KEY: 'model-secret'
  });
  assert.throws(() => validateConfig(config), /STEWIE_QR_LINK_TOKEN must differ from STEWIE_ADMIN_TOKEN/);
});

test('health endpoint reports readiness', async () => {
  const { handler } = build();
  const result = await request(handler, 'GET', '/health');
  assert.equal(result.status, 200);
  assert.match(result.body, /"ok":true/);
});

test('a failed send pauses further sends instead of stalling the queue', async () => {
  const { handler, sent } = build();
  const failing = build({ reply: 'x' });
  failing.evolution.sendText = async () => { throw new Error('not connected'); };
  const payload = webhookPayload('stewie ping', { id: 'backoff-1' });
  await request(failing.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, payload);
  await settle(60);
  assert.equal(failing.sent.length, 0);
  await request(failing.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie again', { id: 'backoff-2' }));
  await settle(60);
  assert.equal(failing.sent.length, 0);
});

test('an unresolvable group name is looked up once, not on every message', async () => {
  let lookups = 0;
  const app = build();
  app.evolution.fetchGroups = async () => { lookups++; throw new Error('group list unavailable'); };
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie hi', { id: 'cache-1' }));
  await settle();
  await request(app.handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie hi again', { id: 'cache-2' }));
  await settle();
  assert.equal(lookups, 1);
});

test('a silent model decision sends nothing for ambient group chatter', async () => {
  const app = build();
  app.memory.updateSettings('120363000000000000@g.us', { mode: 'always' }, 'group');
  app.evolution.sendText = async () => { app.sent.push({ to: 'x', text: 'should not happen' }); };
  const brain = {
    generate: async () => null,
    complete: async () => 'ok',
    buildMessages: () => [{ role: 'user', content: 'x' }],
    chat: async () => ({ content: null, toolCalls: [] })
  };
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain,
    tools: app.tools,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('morning all', { id: 'silent-1' }));
  await settle();
  assert.equal(app.sent.length, 0);
});

test('personas can be listed through the admin api', async () => {
  const { handler } = build();
  const result = await request(handler, 'GET', '/admin/personas', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(result.status, 200);
  assert.match(result.body, /stewie/);
  assert.match(result.body, /hector/);
});

test('a character can be compiled into a persona through the admin api', async () => {
  const app = build();
  const brain = {
    generate: async () => 'ok',
    complete: async () => 'You are a calm and deliberate character.',
    buildMessages: () => [{ role: 'user', content: 'x' }],
    chat: async () => ({ content: 'ok', toolCalls: [] })
  };
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain,
    tools: app.tools,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/persona',
    JSON.stringify({ character: 'Testy McTestface', notes: 'cheerful' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 200);
  assert.match(result.body, /testy-mctestface/);
  const list = await request(handler, 'GET', '/admin/personas', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.match(list.body, /testy-mctestface/);
  const cleanup = await request(handler, 'DELETE', '/admin/persona/testy-mctestface', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(cleanup.status, 200);
});

test('the character compiler requires a character name', async () => {
  const { handler } = build();
  const result = await request(handler, 'POST', '/admin/persona', JSON.stringify({}), { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.equal(result.status, 400);
});

test('a group can be enabled by name', async () => {
  const app = build();
  app.evolution.fetchGroups = async () => [
    { id: '120363000000000000@g.us', subject: 'Existing Group' },
    { id: '120363111111111111@g.us', subject: 'SafAi Exec Team' }
  ];
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'ok', buildMessages: () => [{ role: 'user', content: 'x' }], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    tools: { schemas: [], selectSchemas: () => [], execute: async () => ({ ok: true, result: null }), has: () => false },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/group-by-name',
    JSON.stringify({ name: 'safai', mode: 'mention', enabled: true }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 200);
  assert.match(result.body, /120363111111111111@g\.us/);
});

test('an ambiguous group name is reported instead of guessed', async () => {
  const app = build();
  app.evolution.fetchGroups = async () => [
    { id: '1@g.us', subject: 'Team Alpha' },
    { id: '2@g.us', subject: 'Team Beta' }
  ];
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'ok', buildMessages: () => [{ role: 'user', content: 'x' }], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    tools: { schemas: [], selectSchemas: () => [], execute: async () => ({ ok: true, result: null }), has: () => false },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/group-by-name',
    JSON.stringify({ name: 'team' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 409);
  assert.match(result.body, /multiple groups matched/);
});

test('all groups can be opened in one call', async () => {
  const app = build();
  app.evolution.fetchGroups = async () => [
    { id: '1@g.us', subject: 'One' },
    { id: '2@g.us', subject: 'Two' }
  ];
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'ok', buildMessages: () => [{ role: 'user', content: 'x' }], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    tools: { schemas: [], selectSchemas: () => [], execute: async () => ({ ok: true, result: null }), has: () => false },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/groups/bulk',
    JSON.stringify({ mode: 'question', enabled: true }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 200);
  assert.match(result.body, /"updated":2/);
  const list = await request(handler, 'GET', '/admin/groups', '', { authorization: `Bearer ${ADMIN_TOKEN}` });
  assert.match(list.body, /"mode":"question"/);
});

test('history from Evolution is used as context when enabled', async () => {
  const app = build();
  let seen = null;
  app.evolution.findMessages = async (jid, limit) => {
    seen = { jid, limit };
    return {
      messages: {
        records: [
          { key: { id: 'old-1', fromMe: false }, pushName: 'Sarah', messageTimestamp: 1700000000, message: { conversation: 'the server was down last night' } },
          { key: { id: 'old-2', fromMe: true }, pushName: 'Você', messageTimestamp: 1700000100, message: { conversation: 'noted' } }
        ]
      }
    };
  };
  const brain = {
    generate: async () => 'ok',
    complete: async () => 'ok',
    buildMessages: () => [{ role: 'user', content: 'x' }],
    chat: async () => ({ content: 'ok', toolCalls: [] })
  };
  app.memory.updateSettings('120363000000000000@g.us', { contextMessages: 20 }, 'group');
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain,
    tools: app.tools,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie what broke?', { id: 'ctx-1' }));
  await settle();
  assert.deepEqual(seen, { jid: '120363000000000000@g.us', limit: 20 });
});

test('history is not fetched when the context size is zero', async () => {
  const app = build();
  let called = false;
  app.evolution.findMessages = async () => { called = true; return { messages: { records: [] } }; };
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'ok', buildMessages: () => [{ role: 'user', content: 'x' }], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    tools: { schemas: [], selectSchemas: () => [], execute: async () => ({ ok: true, result: null }), has: () => false },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie hello', { id: 'ctx-2' }));
  await settle();
  assert.equal(called, false);
});

test('a roast is generated for a target and mentions them', async () => {
  const app = build();
  const sent = [];
  app.evolution.sendText = async (to, text, options) => { sent.push({ to, text, options }); };
  app.evolution.findMessages = async () => ({
    messages: {
      records: [
        { key: { id: 'm1', participant: '111@lid', remoteJid: '120363000000000000@g.us' }, pushName: 'Woody', messageTimestamp: 1000, message: { conversation: 'hi' } }
      ]
    }
  });
  app.evolution.fetchGroups = async () => [{ id: '120363000000000000@g.us', subject: 'SafAi' }];
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'Woody, you absolute legend.' },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/roast',
    JSON.stringify({ chat: 'SafAi', target: 'Woody', note: 'he lurks' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '120363000000000000@g.us');
  assert.deepEqual(sent[0].options, { mentioned: ['111@lid'] });
});

test('an exact group name wins over a partial match', async () => {
  const app = build();
  const sent = [];
  app.evolution.sendText = async (to, text, options) => { sent.push({ to, text, options }); };
  app.evolution.fetchGroups = async () => [
    { id: 'hospitality@g.us', subject: 'SafAi hospitalities' },
    { id: 'exact@g.us', subject: 'SafAi' },
    { id: 'finance@g.us', subject: 'SafAi Finance' }
  ];
  app.evolution.findMessages = async () => ({ messages: { records: [] } });
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'Woody, eat shit.', buildMessages: () => [{ role: 'user', content: 'x' }], chat: async () => ({ content: 'Woody, eat shit.', toolCalls: [] }) },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/roast',
    JSON.stringify({ chat: 'SafAi', target: 'Woody' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 200);
  assert.equal(sent[0].to, 'exact@g.us');
});

test('an ambiguous partial group name is reported, not guessed', async () => {
  const app = build();
  app.evolution.fetchGroups = async () => [
    { id: 'a@g.us', subject: 'Team Alpha' },
    { id: 'b@g.us', subject: 'Team Beta' }
  ];
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: { generate: async () => 'ok', complete: async () => 'x' },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  const result = await request(
    handler,
    'POST',
    '/admin/roast',
    JSON.stringify({ chat: 'Team', target: 'Woody' }),
    { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
  );
  assert.equal(result.status, 409);
});

test('a failed send in one chat does not silence the bot elsewhere', async () => {
  const app = build();
  const failed = new Set(['120363000000000000@g.us']);
  app.evolution.sendText = async (to) => {
    if (failed.has(to)) throw new Error('not a member');
    app.sent.push({ to });
  };
  const handler = createHandler({
    config: app.config,
    evolution: app.evolution,
    memory: app.memory,
    policy: createPolicy(app.config),
    brain: app.brain,
    tools: app.tools,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  });
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie ping', { id: 'bf-1' }));
  await settle(80);
  assert.equal(app.sent.length, 0);
  await request(handler, 'POST', `/webhook/${WEBHOOK_TOKEN}`, webhookPayload('stewie ping', { id: 'bf-2', jid: '15550000005@s.whatsapp.net' }));
  await settle(80);
  assert.equal(app.sent.length, 1);
});
