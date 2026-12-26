const { matchesConfiguredNumber } = require('../personality/cast');

const QUESTION_WORDS = ['what', 'who', 'where', 'when', 'why', 'how', 'which', 'can you', 'could you', 'do you', 'did you', 'is there', 'anyone', 'anybody'];
// Signals that a group message is open to input, so the assistant can add
// value instead of waiting to be called by name.
const INPUT_MARKERS = /\b(thoughts|any idea|any ideas|anyone know|does anyone|who has|who knows|can we|should we|how do we|what do you think|what's the plan|whats the plan|need(s)? (help|a hand|someone)|help me|remind me|deadline|invoice|quote|proposal|budget|price|pricing|client|customer|project|deploy|deployment|website|domain|task|meeting|launch|bug|fix|support|payment|contract|app (build|idea|development))\b/i;
const INVITED_MARKERS = /\b(anyone know|anybody know|does anyone know|can someone|could someone|can anybody|could anybody|anyone got|anybody got|any thoughts|any ideas|thoughts\?|opinions\?|help me|need help|who has|who knows|how do we|should we)\b/i;

// Phrases that show a message is aimed at the assistant, even without its name.
const ADDRESSED_PATTERNS = [
  /^(hey |ok |yo |hmm |right )?(hitch|stewie|hector)\b/i,
  /^(can|could|would|will|you)\b/i,
  /^please\b/i,
  /^help me\b/i,
  /^what do you (think|reckon|suggest)\b/i,
  /^any (idea|thoughts|suggestions)\b/i,
  /^(thoughts|ideas|suggestions|advice)\b/i,
  /^(check|look at|read|open|view|download|remind|calculate|work out|figure out)\b/i,
  /^(give|send|post|reply|follow up|draft|set up|arrange)\b/i,
  /^what('s| is) the\b/i,
  /^how (do|should|much|many)\b/i,
  /^(do|can you) (you|we)\b/i
];

// Group chat rarely uses question marks, so these markers count anywhere.
const QUESTION_MARKERS = /\b(anyone|anybody|anyone\s+else|can someone|could someone|can somebody|help|quick one|any idea|thoughts|opinions|what do you think|anyone know)\b/i;
const DIRECT = 'DIRECT';
const CONTINUATION = 'CONTINUATION';
const INVITED = 'INVITED';
const AMBIENT = 'AMBIENT';
const NOT_RELEVANT = 'NOT_RELEVANT';

function isQuestion(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('?')) return true;
  const lower = trimmed.toLowerCase();
  if (QUESTION_WORDS.some(word => lower.startsWith(word))) return true;
  return QUESTION_MARKERS.test(trimmed);
}

function isAddressed(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  return ADDRESSED_PATTERNS.some(pattern => pattern.test(value));
}

function textMentionsBot(text, config) {
  const haystack = String(text || '').toLowerCase();
  const names = [config?.botName, ...(config?.aliases || [])].filter(Boolean).map(name => name.toLowerCase());
  return names.some(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(haystack);
  });
}

function classifyEngagement({ message, config, continuation = false } = {}) {
  const text = String(message?.text || '');
  const aliases = [config?.botName, ...(config?.aliases || [])].filter(Boolean);
  const mentionedByText = textMentionsBot(text, { botName: aliases[0], aliases: aliases.slice(1) });
  const botNumber = config?.identityNumbers?.bot;
  const mentionedByJid = botNumber && (message?.mentionedJids || []).some(jid => matchesConfiguredNumber(jid, botNumber));
  const quotedBot = message?.quoted?.isBotMessage
    || (botNumber && matchesConfiguredNumber(message?.quoted?.participantId, botNumber));

  if (!message?.isGroup) return DIRECT;
  if (mentionedByText || mentionedByJid || quotedBot) return DIRECT;
  if (continuation) return CONTINUATION;
  if (/^(?:hey\s+|ok\s+|please\s+)?(?:can|could|would|will)\s+you\b|^please\s+(?:check|look|read|open|send|calculate|remind)\b/i.test(text)) return DIRECT;
  if (INVITED_MARKERS.test(text)) return INVITED;
  if (message?.mode === 'addressed' && isAddressed(text)) return DIRECT;
  if (message?.mode === 'question' && isQuestion(text)) return INVITED;
  if (message?.mode === 'active' && INPUT_MARKERS.test(text)) return INVITED;
  if (message?.mode === 'always') return AMBIENT;
  return NOT_RELEVANT;
}

/**
 * Decides whether the bot should answer a given message.
 * Every rejection has a stable reason code so behaviour is auditable.
 */
function createPolicy(config, options = {}) {
  const random = options.random || Math.random;
  const now = options.now || (() => Date.now());

  function mentionsBot(text) {
    return textMentionsBot(text, config);
  }

  function decide(input) {
    const { message, settings, lastReplyAt = 0, chatReplyCount = 0, globalReplyCount = 0, continuation = false } = input;
    const mode = settings.mode || (message.isGroup ? config.groupMode : config.dmMode);
    const engagement = classifyEngagement({ message: { ...message, mode }, config, continuation });
    const mandatory = [DIRECT, CONTINUATION, INVITED].includes(engagement);

    if (settings.enabled === false) return { reply: false, reason: 'disabled', engagement, mandatory };
    if (mode === 'never') return { reply: false, reason: 'mode_never', engagement, mandatory };

    if (mode === 'mention' && ![DIRECT, CONTINUATION, INVITED].includes(engagement)) {
      return { reply: false, reason: 'not_mentioned', engagement, mandatory };
    }
    if (mode === 'question' && ![DIRECT, CONTINUATION, INVITED].includes(engagement)) {
      return { reply: false, reason: 'not_a_question', engagement, mandatory };
    }
    if (mode === 'addressed' && ![DIRECT, CONTINUATION, INVITED].includes(engagement)) {
      return { reply: false, reason: 'not_addressed', engagement, mandatory };
    }
    if (mode === 'active' && ![DIRECT, CONTINUATION, INVITED].includes(engagement)) {
      return { reply: false, reason: 'not_addressed', engagement, mandatory };
    }

    const cooldownMs = Math.max(0, config.cooldownSeconds) * 1000;
    if (!mandatory && cooldownMs && lastReplyAt && now() - lastReplyAt < cooldownMs) {
      return { reply: false, reason: 'cooldown', engagement, mandatory };
    }

    if (!mandatory && config.maxRepliesPerChatPerHour && chatReplyCount >= config.maxRepliesPerChatPerHour) {
      return { reply: false, reason: 'hard_rate_limit', limit: 'chat_hourly_cap', engagement, mandatory };
    }
    if (!mandatory && config.maxRepliesPerHour && globalReplyCount >= config.maxRepliesPerHour) {
      return { reply: false, reason: 'hard_rate_limit', limit: 'global_hourly_cap', engagement, mandatory };
    }

    // Probability gates ambient replies only. Explicit engagements and invitations are never randomized away.
    const probability = settings.probability ?? config.responseProbability;
    if (!mandatory && probability < 1 && random() > probability) return { reply: false, reason: 'probability', engagement, mandatory };

    return {
      reply: true,
      reason: engagement === DIRECT ? 'direct' : engagement === CONTINUATION ? 'continuation' : engagement === INVITED ? 'invited' : 'ambient',
      engagement,
      mandatory
    };
  }

  return { decide, mentionsBot, isQuestion, isAddressed, INPUT_MARKERS };
}

module.exports = { createPolicy, classifyEngagement, isQuestion, isAddressed, textMentionsBot, DIRECT, CONTINUATION, INVITED, AMBIENT, NOT_RELEVANT, QUESTION_WORDS };
