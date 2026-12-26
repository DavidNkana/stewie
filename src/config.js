const DEFAULTS = {
  port: 8099,
  host: '127.0.0.1',
  evolutionBaseUrl: 'http://127.0.0.1:8080',
  evolutionInstance: 'stewie',
  model: 'gpt-5.6-luna',
  botName: 'Hector',
  groupMode: 'mention',
  dmMode: 'always',
  cooldownSeconds: 0,
  maxRepliesPerChatPerHour: 20,
  maxRepliesPerHour: 60,
  historySize: 30,
  contextMaxChars: 14000,
  contextMessages: 0,
  retentionDays: 7,
  continuationWindowMs: 15 * 60 * 1000,
  maxInboxPending: 500,
  maxMessageAttempts: 3,
  socialGroupIds: '*',
  responseProbability: 1,
  requestTimeoutMs: 20000,
  evolutionTimeoutMs: 15000,
  groupListTimeoutMs: 90000,
  sendBackoffMs: 60000,
  maxReplyChars: 900
};

const MODES = new Set(['never', 'mention', 'question', 'addressed', 'active', 'always']);

function int(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function csv(value) {
  return String(value || '').split(',').map(item => item.trim()).filter(Boolean);
}

function buildConfig(env = process.env) {
  return {
    port: int(env.STEWIE_PORT, DEFAULTS.port),
    host: env.STEWIE_HOST || DEFAULTS.host,
    evolutionBaseUrl: (env.EVOLUTION_BASE_URL || DEFAULTS.evolutionBaseUrl).replace(/\/+$/, ''),
    evolutionApiKey: env.EVOLUTION_API_KEY || '',
    evolutionInstance: env.EVOLUTION_INSTANCE || DEFAULTS.evolutionInstance,
    webhookToken: env.STEWIE_WEBHOOK_TOKEN || '',
    adminToken: env.STEWIE_ADMIN_TOKEN || '',
    qrLinkToken: env.STEWIE_QR_LINK_TOKEN || '',
    // Model credentials are provider specific. STEWIE_MODEL_* wins so that a
    // global OPENAI_API_KEY in the shell cannot silently point the bot at the
    // wrong provider.
    modelApiKey: env.STEWIE_MODEL_API_KEY || env.OPENAI_API_KEY || '',
    modelBaseUrl: (env.STEWIE_MODEL_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: env.STEWIE_MODEL || env.OPENAI_MODEL || DEFAULTS.model,
    botName: env.STEWIE_BOT_NAME || DEFAULTS.botName,
    aliases: (env.STEWIE_BOT_ALIASES || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean),
    identityNumbers: {
      bot: env.STEWIE_BOT_NUMBER || '',
      naazeem: env.STEWIE_NAAZEEM_NUMBER || '',
      david: env.STEWIE_DAVID_NUMBER || '',
      admins: csv(env.STEWIE_ADMIN_NUMBERS)
    },
    socialGroupIds: csv(env.STEWIE_SOCIAL_GROUP_IDS || DEFAULTS.socialGroupIds),
    persona: env.STEWIE_PERSONA || '',
    personaId: env.STEWIE_PERSONA_ID || 'hector',
    timezone: env.STEWIE_TIMEZONE || 'Africa/Johannesburg',
    groupMode: env.STEWIE_GROUP_MODE || DEFAULTS.groupMode,
    dmMode: env.STEWIE_DM_MODE || DEFAULTS.dmMode,
    cooldownSeconds: int(env.STEWIE_COOLDOWN_SECONDS, DEFAULTS.cooldownSeconds),
    maxRepliesPerChatPerHour: int(env.STEWIE_MAX_REPLIES_PER_CHAT_PER_HOUR, DEFAULTS.maxRepliesPerChatPerHour),
    maxRepliesPerHour: int(env.STEWIE_MAX_REPLIES_PER_HOUR, DEFAULTS.maxRepliesPerHour),
    historySize: int(env.STEWIE_HISTORY_SIZE, DEFAULTS.historySize),
    contextMaxChars: int(env.STEWIE_CONTEXT_MAX_CHARS, DEFAULTS.contextMaxChars),
    contextMessages: int(env.STEWIE_CONTEXT_MESSAGES, DEFAULTS.contextMessages),
    retentionDays: int(env.STEWIE_RETENTION_DAYS, DEFAULTS.retentionDays),
    continuationWindowMs: int(env.STEWIE_CONTINUATION_WINDOW_MS, DEFAULTS.continuationWindowMs),
    maxInboxPending: int(env.STEWIE_MAX_INBOX_PENDING, DEFAULTS.maxInboxPending),
    maxMessageAttempts: int(env.STEWIE_MAX_MESSAGE_ATTEMPTS, DEFAULTS.maxMessageAttempts),
    responseProbability: Number(env.STEWIE_RESPONSE_PROBABILITY ?? DEFAULTS.responseProbability),
    requestTimeoutMs: int(env.STEWIE_REQUEST_TIMEOUT_MS, DEFAULTS.requestTimeoutMs),
    evolutionTimeoutMs: int(env.STEWIE_EVOLUTION_TIMEOUT_MS, DEFAULTS.evolutionTimeoutMs),
    groupListTimeoutMs: int(env.STEWIE_GROUP_LIST_TIMEOUT_MS, DEFAULTS.groupListTimeoutMs),
    sendBackoffMs: int(env.STEWIE_SEND_BACKOFF_MS, DEFAULTS.sendBackoffMs),
    maxReplyChars: int(env.STEWIE_MAX_REPLY_CHARS, DEFAULTS.maxReplyChars),
    stateFile: env.STEWIE_STATE_FILE || 'data/state.json',
    uploadDir: env.STEWIE_UPLOAD_DIR || 'data/uploads',
    internalGroupIds: env.STEWIE_INTERNAL_GROUP_IDS || '',
    identityMode: env.STEWIE_IDENTITY_MODE || 'persona',
    knowledgeFile: env.STEWIE_KNOWLEDGE_FILE || 'knowledge/safai.json',
    leadFile: env.STEWIE_LEAD_FILE || 'data/leads.json',
    leadRetentionDays: int(env.STEWIE_LEAD_RETENTION_DAYS, 90),
    reminderFile: env.STEWIE_REMINDER_FILE || 'data/reminders.json',
    groupCacheFile: env.STEWIE_GROUP_CACHE_FILE || 'data/groups-cache.json',
    logLevel: env.STEWIE_LOG_LEVEL || 'info'
  };
}

function validateConfig(config) {
  const missing = [];
  if (!config.evolutionApiKey) missing.push('EVOLUTION_API_KEY');
  if (!config.webhookToken) missing.push('STEWIE_WEBHOOK_TOKEN');
  if (!config.adminToken) missing.push('STEWIE_ADMIN_TOKEN');
  if (!config.modelApiKey) missing.push('STEWIE_MODEL_API_KEY');
  if (missing.length) throw new Error(`missing required configuration: ${missing.join(', ')}`);
  if (config.qrLinkToken && config.qrLinkToken === config.adminToken) {
    throw new Error('STEWIE_QR_LINK_TOKEN must differ from STEWIE_ADMIN_TOKEN');
  }
  if (!MODES.has(config.groupMode)) throw new Error(`invalid STEWIE_GROUP_MODE: ${config.groupMode}`);
  if (!MODES.has(config.dmMode)) throw new Error(`invalid STEWIE_DM_MODE: ${config.dmMode}`);
  if (config.responseProbability < 0 || config.responseProbability > 1) {
    throw new Error('STEWIE_RESPONSE_PROBABILITY must be between 0 and 1');
  }
  return config;
}

module.exports = { DEFAULTS, MODES, buildConfig, validateConfig };
