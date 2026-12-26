const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConfig } = require('../src/config');
const { createPolicy } = require('../src/policy');

const config = {
  botName: 'Hector',
  aliases: ['stewie', 'luna'],
  groupMode: 'mention',
  dmMode: 'always',
  cooldownSeconds: 20,
  maxRepliesPerChatPerHour: 3,
  maxRepliesPerHour: 10,
  responseProbability: 1,
  identityNumbers: { bot: '+15550000002' }
};

const groupMessage = { isGroup: true, text: 'Hector what do you think?' };

test('the default assistant name is Hector and its former name no longer triggers', () => {
  const hectorConfig = buildConfig({});
  assert.equal(hectorConfig.botName, 'Hector');
  assert.equal(hectorConfig.personaId, 'hector');
  const policy = createPolicy(hectorConfig);
  assert.equal(policy.decide({ message: { isGroup: true, text: 'Hector, can you help?' }, settings: { enabled: true } }).reply, true);
  assert.equal(policy.decide({ message: { isGroup: true, text: 'Alex, can you help?' }, settings: { enabled: true } }).reason, 'not_mentioned');
});

test('group mode mention only replies when the bot is named', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  assert.equal(policy.decide({ message: groupMessage, settings: { enabled: true } }).reply, true);
  assert.equal(policy.decide({ message: { isGroup: true, text: 'chicken tonight?' }, settings: { enabled: true } }).reason, 'not_mentioned');
});

test('aliases count as mentions', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  assert.equal(policy.decide({ message: { isGroup: true, text: 'luna thoughts' }, settings: { enabled: true } }).reply, true);
});

test('a native WhatsApp mention triggers without typing Hector', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0.999 });
  const result = policy.decide({
    message: { isGroup: true, text: 'What do you think?', mentionedJids: ['15550000002@s.whatsapp.net'] },
    settings: { enabled: true, mode: 'mention' },
    lastReplyAt: 999
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'DIRECT');
  assert.equal(result.mandatory, true);
});

test('a WhatsApp quote of Hector is a direct engagement', () => {
  const policy = createPolicy(config, { now: () => 1000 });
  const result = policy.decide({
    message: { isGroup: true, text: 'the other one', quoted: { participantId: '15550000002@s.whatsapp.net' } },
    settings: { enabled: true, mode: 'mention' },
    lastReplyAt: 999
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'DIRECT');
});

test('a same-participant follow-up is a continuation even without Hector text', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0.999 });
  const result = policy.decide({
    message: { isGroup: true, text: 'How did he die?', senderId: '15550000001@s.whatsapp.net' },
    settings: { enabled: true, mode: 'mention', probability: 0 },
    continuation: true,
    lastReplyAt: 999
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'CONTINUATION');
});

test('native WhatsApp mention triggers a mandatory direct reply without typed alias', () => {
  const policy = createPolicy({ ...config, responseProbability: 0.01 }, { now: () => 1000, random: () => 0.999 });
  const result = policy.decide({
    message: { isGroup: true, text: 'How did he die?', mentionedJids: ['15550000002@s.whatsapp.net'] },
    settings: { enabled: true, mode: 'mention' },
    lastReplyAt: 1000 - 1
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'DIRECT');
  assert.equal(result.mandatory, true);
});

test('a quoted reply to Hector is a mandatory direct engagement', () => {
  const policy = createPolicy(config, { now: () => 1000 });
  const result = policy.decide({
    message: { isGroup: true, text: 'the other one', quoted: { participantId: '15550000002@s.whatsapp.net' } },
    settings: { enabled: true, mode: 'mention' },
    lastReplyAt: 1000 - 1
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'DIRECT');
});

test('a same-speaker continuation remains active without repeating Hector', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0.999 });
  const result = policy.decide({
    message: { isGroup: true, text: 'How did he die?', senderId: '15550000001@s.whatsapp.net' },
    settings: { enabled: true, mode: 'mention', probability: 0 },
    continuation: true,
    lastReplyAt: 1000 - 1
  });
  assert.equal(result.reply, true);
  assert.equal(result.engagement, 'CONTINUATION');
});

test('disabled groups never reply', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({ message: groupMessage, settings: { enabled: false } });
  assert.equal(decision.reply, false);
  assert.equal(decision.reason, 'disabled');
});

test('question mode replies to questions and mentions', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'question' };
  assert.equal(policy.decide({ message: { isGroup: true, text: 'anyone seen the doc?' }, settings }).reply, true);
  assert.equal(policy.decide({ message: { isGroup: true, text: 'just chatting' }, settings }).reason, 'not_a_question');
});

test('direct chats use the dm mode', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  assert.equal(policy.decide({ message: { isGroup: false, text: 'hey' }, settings: {} }).reply, true);
});

test('cooldown blocks ambient replies but not direct engagement', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({ message: { isGroup: true, text: 'morning all' }, settings: { enabled: true, mode: 'always' }, lastReplyAt: 1000 - 5000 });
  assert.equal(decision.reply, false);
  assert.equal(decision.reason, 'cooldown');
  const direct = policy.decide({ message: groupMessage, settings: { enabled: true }, lastReplyAt: 1000 - 5000 });
  assert.equal(direct.reply, true);
  assert.equal(direct.engagement, 'DIRECT');
});

test('a direct-message follow-up is not dropped by the ambient cooldown', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({
    message: { isGroup: false, text: 'who are you?' },
    settings: { enabled: true, mode: 'always' },
    lastReplyAt: 1000 - 5000
  });
  assert.equal(decision.reply, true);
  assert.equal(decision.engagement, 'DIRECT');
  assert.equal(decision.reason, 'direct');
});

test('the application default has no reply cooldown', () => {
  const defaults = buildConfig({});
  assert.equal(defaults.cooldownSeconds, 0);
  const policy = createPolicy(defaults, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({
    message: { isGroup: false, text: 'who are you?' },
    settings: { enabled: true },
    lastReplyAt: 1000 - 1000
  });
  assert.equal(decision.reply, true);
  assert.equal(decision.reason, 'direct');
});

test('per-chat and global hourly caps are enforced', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const ambient = { isGroup: true, text: 'morning all' };
  const capped = policy.decide({ message: ambient, settings: { enabled: true, mode: 'always' }, chatReplyCount: 3 });
  assert.equal(capped.reason, 'hard_rate_limit');
  assert.equal(capped.limit, 'chat_hourly_cap');
  const global = policy.decide({ message: ambient, settings: { enabled: true, mode: 'always' }, globalReplyCount: 10 });
  assert.equal(global.reason, 'hard_rate_limit');
  assert.equal(global.limit, 'global_hourly_cap');
});

test('explicit Hector mentions bypass hourly caps', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({
    message: { isGroup: true, text: 'Hector, please help.' },
    settings: { enabled: true, mode: 'mention' },
    chatReplyCount: 100,
    globalReplyCount: 1000
  });
  assert.equal(decision.reply, true);
  assert.equal(decision.engagement, 'DIRECT');
  assert.equal(decision.reason, 'direct');
});

test('probability gate only suppresses ambient replies', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0.99 });
  const decision = policy.decide({ message: { isGroup: true, text: 'morning all' }, settings: { enabled: true, mode: 'always', probability: 0.5 } });
  assert.equal(decision.reply, false);
  assert.equal(decision.reason, 'probability');
});

test('never mode blocks everything', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const decision = policy.decide({ message: { isGroup: false, text: 'hello' }, settings: { mode: 'never' } });
  assert.equal(decision.reason, 'mode_never');
});

test('probability never suppresses an explicit mention or invitation', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0.999 });
  const mentioned = policy.decide({ message: { isGroup: true, text: 'stewie help' }, settings: { enabled: true, probability: 0.1 } });
  assert.equal(mentioned.reply, true);
  const invited = policy.decide({ message: { isGroup: true, text: 'anyone know who has the invoice?' }, settings: { enabled: true, probability: 0.1, mode: 'question' } });
  assert.equal(invited.reply, true);
  assert.equal(invited.engagement, 'INVITED');
});

test('group chat questions are detected without a question mark', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'question' };
  for (const text of ['anyone got the numbers', 'help me with this', 'can someone look at the build', 'quick one, is the site up']) {
    assert.equal(policy.decide({ message: { isGroup: true, text }, settings }).reply, true, text);
  }
  assert.equal(policy.decide({ message: { isGroup: true, text: 'ok thanks' }, settings }).reason, 'not_a_question');
});

test('addressed mode replies when someone talks to the bot without naming it', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'addressed' };
  for (const text of ['can you look at this quote', 'what do you think?', 'remind me to chase the invoice', 'please check the numbers']) {
    assert.equal(policy.decide({ message: { isGroup: true, text }, settings }).reply, true, text);
  }
});

test('addressed mode stays quiet for ordinary chatter', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'addressed' };
  assert.equal(policy.decide({ message: { isGroup: true, text: 'ok thanks' }, settings }).reason, 'not_addressed');
  assert.equal(policy.decide({ message: { isGroup: true, text: 'see you at 5' }, settings }).reason, 'not_addressed');
});

test('active mode joins in on work messages without being named', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'active' };
  for (const text of ['the client wants 30 day terms', 'any thoughts on the launch date?', 'who has the domain login', 'we need the invoice chased']) {
    assert.equal(policy.decide({ message: { isGroup: true, text }, settings }).reply, true, text);
  }
});

test('active mode still ignores pure chatter', () => {
  const policy = createPolicy(config, { now: () => 1000, random: () => 0 });
  const settings = { enabled: true, mode: 'active' };
  assert.equal(policy.decide({ message: { isGroup: true, text: 'ok thanks' }, settings }).reason, 'not_addressed');
  assert.equal(policy.decide({ message: { isGroup: true, text: 'morning all' }, settings }).reason, 'not_addressed');
});
