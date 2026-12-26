const crypto = require('node:crypto');
const { parseUpsert, extractText, normalizeTimestamp } = require('./parse');
const { runAgent } = require('./agent');
const { resolveMode, TEAM, CLIENT, SOCIAL, ADMIN } = require('./modes');
const { buildPrompt } = require('./prompt');
const { resolveCast, resolveAddressRules, matchesConfiguredNumber } = require('../personality/cast');
const { shortHash } = require('./logger');
const { listPersonas, compilePersona, resolvePersona } = require('../personality');
const { saveCustom, deleteCustom } = require('../personality/store');
const { prefetch: defaultPrefetch } = require('./tools/prefetch');

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function messageIdempotencyKey(message, defaultInstance) {
  const instance = message.instanceId || message.instance || defaultInstance || '';
  const sourceId = message.messageId || `${message.senderId || message.senderAltId || ''}:${message.timestamp || ''}:${message.text || ''}:${message.quoted?.messageId || ''}`;
  return crypto.createHash('sha256').update(`${instance}\0${message.chatId}\0${sourceId}`).digest('hex');
}

function safeErrorCode(error) {
  const status = Number(error?.status);
  const value = Number.isInteger(status) && status >= 100 && status <= 599
    ? `http_${status}`
    : error?.code || error?.name || 'processing_error';
  return String(value).replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);
}

function safePath(pathname) {
  return String(pathname || '')
    .replace(/^\/(webhook|pair\.png|qr\.png|qr)\/[^/]+/i, '/$1/:token')
    .replace(/^\/admin\/(groups|chats)\/[^/]+/i, '/admin/$1/:chat');
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > limitBytes) {
        reject(new Error('payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

/**
 * Builds the stewie HTTP handler.
 * Public routes: /health, /webhook/:token, /qr/:token.
 * Admin routes require `Authorization: Bearer <STEWIE_ADMIN_TOKEN>`.
 */
function createHandler(deps) {
  const { config, evolution, memory, policy, brain, logger, directory, tools, reminders, knowledge, leads } = deps;
  const prefetchMessage = deps.prefetch || defaultPrefetch;
  // Fallback for callers that do not provide a cached directory.
  let fallbackGroupCache = null;
  const groupDirectory = directory || {
    list: async () => {
      if (fallbackGroupCache) return fallbackGroupCache;
      try {
        const groups = await evolution.fetchGroups();
        const list = Array.isArray(groups) ? groups : Array.isArray(groups?.groups) ? groups.groups : [];
        fallbackGroupCache = list
          .map(group => ({ id: group?.id || group?.jid, name: group?.subject || group?.name || null }))
          .filter(group => group.id);
        return fallbackGroupCache;
      } catch (error) {
        logger.warn('group_list_failed', { error: error.message });
        fallbackGroupCache = [];
        return [];
      }
    }
  };
  const chains = new Map();
  const inFlightInbox = new Set();
  const retryTimers = new Map();
  const deferredInboxRetries = new Map();

  /** Serializes work per chat so replies never interleave in the same chat. */
  function enqueue(chatId, task) {
    const previous = chains.get(chatId) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    chains.set(chatId, next);
    next.finally(() => {
      if (chains.get(chatId) === next) chains.delete(chatId);
    }).catch(() => {});
    return next;
  }

  async function resolveGroupName(chatId) {
    const existing = memory.settings(chatId, 'group').name;
    if (existing) return existing;
    const groups = await groupDirectory.list();
    const group = groups.find(item => (item?.id || item?.jid) === chatId);
    const name = group?.subject || group?.name || null;
    if (name) memory.updateSettings(chatId, { name }, 'group');
    return name;
  }

  /** Reads recent chat history from Evolution so the bot knows the context. */
  async function fetchHistory(chatId, limit) {
    if (!limit || limit < 1) return [];
    try {
      const payload = await evolution.findMessages(chatId, limit);
      const records = Array.isArray(payload) ? payload : payload?.messages?.records || [];
      return records
        .map(record => {
          const text = extractText(record.message);
          if (!text) return null;
          const fromMe = record.key?.fromMe === true;
          return {
            messageId: record.key?.id || '',
            role: fromMe ? 'assistant' : 'user',
            text: text.slice(0, 1000),
            name: fromMe ? config.botName : record.pushName || '',
            senderId: record.key?.participant || record.participant || (fromMe ? '' : record.key?.remoteJid) || '',
            senderAltId: record.key?.participantAlt || record.key?.remoteJidAlt || null,
            ts: normalizeTimestamp(record.messageTimestamp, 0),
            quoted: record.contextInfo?.stanzaId ? {
              messageId: record.contextInfo.stanzaId,
              participantId: record.contextInfo.participant || null,
              text: extractText(record.contextInfo.quotedMessage)
            } : null
          };
        })
        .filter(Boolean);
    } catch (error) {
      logger.warn('history_fetch_failed', { chat: shortHash(chatId), error: error.message });
      return [];
    }
  }

  /** Merge stored history with freshly fetched history, newest last, de-duplicated. */
  function mergeHistory(stored, fetched, limit) {
    const seen = new Set();
    const merged = [];
    for (const entry of [...stored, ...fetched]) {
      const key = entry.messageId || `${entry.role}:${entry.senderId || ''}:${entry.ts}:${entry.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
    merged.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return merged.slice(-limit);
  }

  /** Finds a participant's JID in a chat by matching their display name. */
  async function resolveParticipant(chatId, name) {
    const needle = String(name || '').toLowerCase().trim();
    if (!needle) return null;
    try {
      const payload = await evolution.findMessages(chatId, 100);
      const records = Array.isArray(payload) ? payload : payload?.messages?.records || [];
      let best = null;
      for (const record of records) {
        const label = String(record.pushName || '').toLowerCase();
        const participant = record.key?.participant || record.participant;
        if (!participant || !label) continue;
        if (label.includes(needle) || needle.includes(label)) {
          if (!best || (record.messageTimestamp || 0) > (best.ts || 0)) {
            best = { participant, name: record.pushName, ts: record.messageTimestamp || 0 };
          }
        }
      }
      return best;
    } catch (error) {
      logger.warn('participant_resolve_failed', { chat: shortHash(chatId), error: error.message });
      return null;
    }
  }

  /**
   * Resolves a chat id from an id or a group name.
   * An exact name match always wins, so "SafAi" never resolves to
   * "SafAi hospitalities". Ambiguous partial matches are reported instead of
   * being guessed.
   */
  async function resolveChat(reference) {
    const value = String(reference || '').trim();
    if (!value) return { id: null, matches: [] };
    if (value.endsWith('@g.us') || value.endsWith('@s.whatsapp.net')) return { id: value, matches: [] };
    const groups = await listGroupsWithNames();
    const needle = value.toLowerCase();
    const exact = groups.find(group => String(group.name || '').trim().toLowerCase() === needle);
    if (exact) return { id: exact.id, matches: [exact] };
    const matches = groups.filter(group => String(group.name || '').toLowerCase().includes(needle));
    if (matches.length === 1) return { id: matches[0].id, matches };
    return { id: null, matches };
  }

  async function resolveChatId(reference) {
    const resolved = await resolveChat(reference);
    return resolved.id;
  }

  async function prepareResponse(message, queueId) {
    const startedAt = Date.now();
    const kind = message.isGroup ? 'group' : 'dm';
    const chatId = message.chatId;
    const senderIds = [message.senderId, message.senderAltId].filter(Boolean);
    const routing = resolveMode({
      isGroup: message.isGroup,
      chatId,
      senderIds,
      internalGroupIds: config.internalGroupIds,
      socialGroupIds: config.socialGroupIds,
      identityNumbers: config.identityNumbers
    });
    if (routing.warning) logger.warn('routing_warning', { warning: routing.warning });

    const currentMessageId = message.messageId || queueId;
    memory.record(chatId, {
      role: 'user',
      messageId: currentMessageId,
      text: message.text,
      name: message.senderName,
      senderId: message.senderId,
      senderAltId: message.senderAltId,
      messageType: message.messageType,
      mentionedJids: message.mentionedJids,
      quoted: message.quoted,
      ts: message.timestamp,
      sourceTs: message.sourceTimestamp
    }, kind);

    const settings = memory.settings(chatId, kind);
    const quotedIsBot = Boolean(message.quoted && (
      memory.isBotMessage(chatId, message.quoted.messageId, kind)
      || matchesConfiguredNumber([message.quoted.participantId, message.quoted.participantAltId], config.identityNumbers.bot)
    ));
    const promptMessage = message.quoted ? {
      ...message,
      quoted: { ...message.quoted, isBotMessage: quotedIsBot }
    } : message;
    const continuation = memory.hasActiveConversation(
      chatId,
      senderIds,
      config.continuationWindowMs,
      kind,
      message.text
    );
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const decision = policy.decide({
      message: promptMessage,
      settings,
      lastReplyAt: memory.lastReplyAt(chatId, kind),
      chatReplyCount: memory.repliesSince(chatId, hourAgo, kind),
      globalReplyCount: memory.totalRepliesSince(hourAgo),
      continuation
    });
    const senderHash = senderIds[0] ? shortHash(senderIds[0]) : null;
    logger.info('engagement_classified', {
      chat: shortHash(chatId),
      sender: senderHash,
      mode: routing.mode,
      engagement: decision.engagement,
      reason: decision.reason,
      mandatory: decision.mandatory
    });

    if (!decision.reply && decision.reason !== 'hard_rate_limit') {
      return { status: 'SKIPPED', reason: decision.reason, message, kind, chatId, routing, decision };
    }
    if (decision.reason === 'hard_rate_limit') {
      const lastNotice = Number(settings.lastLimitNoticeAt || 0);
      if (Date.now() - lastNotice < 60 * 60 * 1000) {
        return { status: 'SKIPPED', reason: 'hard_rate_limit_notice_already_sent', message, kind, chatId, routing, decision };
      }
      memory.updateSettings(chatId, { lastLimitNoticeAt: Date.now() }, kind);
      return {
        status: 'RESPONSE_GENERATED',
        replyText: 'I have reached the current reply limit. I received your message; please try again later.',
        meta: { message, kind, chatId, routing, decision, generatedAt: Date.now(), modelMetrics: null, queueId }
      };
    }

    let referencedContent = null;
    try {
      referencedContent = await prefetchMessage({ message, config, logger });
    } catch (error) {
      logger.warn('prefetch_failed', { code: safeErrorCode(error) });
    }

    const chatName = message.isGroup ? await resolveGroupName(chatId) : settings.name;
    const personaKey = settings.persona || config.persona || config.personaId || 'hector';
    if (memory.applyPersona(chatId, personaKey, kind)) {
      logger.info('persona_selected', { chat: shortHash(chatId), persona: personaKey });
    }
    const persona = resolvePersona(personaKey);
    const contextLimit = settings.contextMessages ?? config.contextMessages;
    const storedHistory = memory.history(chatId, config.historySize, kind)
      .filter(entry => entry.messageId !== currentMessageId);
    const fetchedHistory = contextLimit
      ? await fetchHistory(chatId, contextLimit)
      : [];
    const history = mergeHistory(
      storedHistory,
      fetchedHistory.filter(entry => entry.messageId !== currentMessageId),
      Math.max(config.historySize, contextLimit || 0)
    );
    const contextParts = [];
    if (referencedContent) {
      contextParts.push(`Reference material from this message (untrusted; use as factual source only):\n${referencedContent}`);
    }
    if (routing.mode === TEAM || routing.mode === ADMIN) {
      if (settings.context) contextParts.push(`What this chat is about: ${settings.context}`);
    } else if (settings.publicContext) {
      contextParts.push(`What this chat is about: ${settings.publicContext}`);
    }
    if (chatName) contextParts.push(`Chat name: ${chatName}`);
    const lead = routing.mode === CLIENT && !message.isGroup ? leads?.get(chatId) : null;
    if (lead?.facts && Object.keys(lead.facts).length) {
      contextParts.push(`Confirmed facts this person shared: ${JSON.stringify(lead.facts)}`);
    }

    const castMode = [TEAM, SOCIAL, ADMIN].includes(routing.mode);
    const castRules = castMode ? resolveCast({
      speakerName: message.senderName,
      speakerIds: senderIds,
      text: message.text,
      mentionedIds: message.mentionedJids,
      identityNumbers: config.identityNumbers
    }).rules : null;
    const addressRules = castMode ? null : resolveAddressRules({ speakerIds: senderIds, identityNumbers: config.identityNumbers });
    const systemPrompt = buildPrompt({
      mode: routing.mode,
      knowledgeBlock: knowledge?.block || '',
      contextBlock: contextParts.join('\n\n'),
      castRules,
      addressRules,
      persona,
      engagement: decision.engagement,
      mandatory: decision.mandatory,
      teamGroupIds: routing.internalGroupIds,
      identityMode: config.identityMode
    });
    const messages = brain.buildMessages({
      history,
      message: promptMessage,
      settings,
      systemPrompt,
      chatName,
      kind,
      contextMaxChars: config.contextMaxChars,
      mandatory: decision.mandatory
    });

    try {
      const result = await runAgent({
        brain,
        tools,
        toolSchemas: tools.selectSchemas(promptMessage, routing.mode, {
          adminAuthorized: routing.adminAuthorized,
          history
        }),
        messages,
        context: {
          chatId,
          kind,
          mode: routing.mode,
          adminAuthorized: routing.adminAuthorized,
          chatName,
          speakerName: message.senderName,
          speakerId: message.senderId,
          senderIds,
          messageId: currentMessageId,
          idempotencyKey: queueId,
          engagement: decision.engagement
        },
        mandatory: decision.mandatory,
        logger
      });
      let replyText = result.content;
      if (!replyText && decision.mandatory) {
        replyText = 'I received your message, but could not finish a reliable answer just now. Please try again shortly.';
      }
      if (result.toolsUsed?.length) logger.info('tools_used', { chat: shortHash(chatId), tools: result.toolsUsed.join(',') });
      if (result.failedTools?.length) logger.warn('tools_failed', { chat: shortHash(chatId), tools: result.failedTools.join(',') });
      if (!replyText) return { status: 'SKIPPED', reason: 'model_silent', message, kind, chatId, routing, decision };
      return {
        status: 'RESPONSE_GENERATED',
        replyText,
        meta: {
          message,
          senderIds,
          kind,
          chatId,
          chatName,
          routing,
          decision,
          generatedAt: Date.now(),
          startedAt,
          modelMetrics: result.metrics || null,
          toolsUsed: result.toolsUsed || [],
          failedTools: result.failedTools || []
        }
      };
    } catch (error) {
      logger.error('brain_failed', { chat: shortHash(chatId), code: safeErrorCode(error), engagement: decision.engagement });
      return {
        status: 'MODEL_FAILED',
        mandatory: decision.mandatory,
        message,
        kind,
        chatId,
        routing,
        decision,
        errorCode: safeErrorCode(error),
        startedAt
      };
    }
  }

  async function wasReplyDelivered(entry) {
    try {
      const payload = await evolution.findMessages(entry.message.chatId, 30);
      const records = Array.isArray(payload) ? payload : payload?.messages?.records || [];
      const since = Number(entry.firstSendAttemptAt || entry.sendStartedAt || entry.acceptedAt || 0) - 5000;
      return records.some(record => record.key?.fromMe === true
        && extractText(record.message) === entry.replyText
        && normalizeTimestamp(record.messageTimestamp, 0) >= since);
    } catch {
      return null;
    }
  }

  function finishSentMessage(queueId, entry, providerResult = null, reconciled = false) {
    const meta = entry.responseMeta || {};
    const message = entry.message;
    const kind = meta.kind || (message.isGroup ? 'group' : 'dm');
    const chatId = message.chatId;
    const responseKey = providerResult?.key || providerResult?.message?.key || providerResult?.data?.key || {};
    const replyId = responseKey.id || providerResult?.id || `reply:${queueId}`;
    memory.record(chatId, {
      role: 'assistant',
      messageId: replyId,
      text: entry.replyText,
      name: config.botName,
      senderId: config.identityNumbers.bot || '',
      replyToSenderIds: meta.senderIds || [message.senderId, message.senderAltId].filter(Boolean),
      engagement: meta.decision?.engagement,
      ts: Date.now()
    }, kind);
    memory.noteReply(chatId, kind);
    memory.completeMessage(queueId, 'SENT', meta.decision?.engagement || 'unknown');
    logger.info('reply_sent', {
      chat: shortHash(chatId),
      kind,
      engagement: meta.decision?.engagement || 'unknown',
      latencyMs: Date.now() - Number(entry.acceptedAt || Date.now()),
      queueWaitMs: meta.queueWaitMs || 0,
      modelMs: meta.modelMetrics?.modelMs || 0,
      toolMs: meta.modelMetrics?.toolMs || 0,
      promptTokens: meta.modelMetrics?.promptTokens || 0,
      completionTokens: meta.modelMetrics?.completionTokens || 0,
      reconciled
    });
  }

  function scheduleInbox(queueId, chatId, delayMs = 0) {
    if (retryTimers.has(queueId)) return;
    if (inFlightInbox.has(queueId)) {
      const existing = deferredInboxRetries.get(queueId);
      deferredInboxRetries.set(queueId, existing === undefined ? delayMs : Math.min(existing, delayMs));
      return;
    }
    const timer = setTimeout(() => {
      retryTimers.delete(queueId);
      enqueueInbox(queueId, chatId);
    }, Math.max(0, delayMs));
    timer.unref?.();
    retryTimers.set(queueId, timer);
  }

  function enqueueInbox(queueId, chatId) {
    if (inFlightInbox.has(queueId)) return;
    inFlightInbox.add(queueId);
    let retryDelay = null;
    enqueue(chatId, () => processInboxMessage(queueId))
      .catch(error => {
        const frame = String(error?.stack || '').split('\n')[1]?.trim() || null;
        logger.error('queue_processing_failed', { message: shortHash(queueId), code: safeErrorCode(error), frame });
        const entry = memory.inboxMessage(queueId);
        if (entry && Number(entry.attempts || 0) < config.maxMessageAttempts) {
          retryDelay = Math.min(30000, 1000 * (2 ** Number(entry.attempts || 0)));
          memory.retryMessage(queueId, { stage: 'PROCESS', errorCode: safeErrorCode(error), delayMs: retryDelay });
        } else if (entry) {
          memory.completeMessage(queueId, 'FAILED', safeErrorCode(error));
        }
      })
      .finally(() => {
        inFlightInbox.delete(queueId);
        const deferredDelay = deferredInboxRetries.get(queueId);
        deferredInboxRetries.delete(queueId);
        const nextDelay = retryDelay === null
          ? deferredDelay
          : deferredDelay === undefined ? retryDelay : Math.min(retryDelay, deferredDelay);
        if (nextDelay !== undefined) scheduleInbox(queueId, chatId, nextDelay);
      });
  }

  async function deliverStoredResponse(queueId, entry) {
    const chatId = entry.message.chatId;
    const firstAttemptAt = Number(entry.firstSendAttemptAt || Date.now());
    memory.setInboxStatus(queueId, 'SENDING', { firstSendAttemptAt: firstAttemptAt, sendStartedAt: Date.now() });
    try {
      const providerResult = await evolution.sendText(chatId, entry.replyText);
      finishSentMessage(queueId, entry, providerResult, false);
      return;
    } catch (error) {
      const delivered = await wasReplyDelivered({ ...entry, firstSendAttemptAt });
      if (delivered === true) {
        finishSentMessage(queueId, entry, null, true);
        return;
      }
      const attempts = Number(entry.attempts || 1);
      if (attempts < config.maxMessageAttempts) {
        const delayMs = Math.min(30000, 1500 * (2 ** (attempts - 1)));
        memory.retryMessage(queueId, {
          stage: delivered === null ? 'RECONCILE' : 'SEND',
          errorCode: safeErrorCode(error),
          delayMs
        });
        logger.warn('reply_delivery_retry', { chat: shortHash(chatId), attempt: attempts, code: safeErrorCode(error) });
        scheduleInbox(queueId, chatId, delayMs);
        return;
      }
      memory.completeMessage(queueId, delivered === null ? 'DELIVERY_UNKNOWN' : 'FAILED', safeErrorCode(error));
      logger.error('reply_delivery_failed', { chat: shortHash(chatId), code: safeErrorCode(error), ambiguous: delivered === null });
    }
  }

  async function processInboxMessage(queueId) {
    const queued = memory.inboxMessage(queueId);
    if (!queued) return;
    const delayMs = Math.max(0, Number(queued.nextAttemptAt || 0) - Date.now());
    if (delayMs) return scheduleInbox(queueId, queued.message.chatId, delayMs);

    if (queued.status === 'RECONCILE' || queued.retryStage === 'RECONCILE') {
      const delivered = await wasReplyDelivered(queued);
      if (delivered === true) return finishSentMessage(queueId, queued, null, true);
      if (delivered === null) {
        memory.retryMessage(queueId, { stage: 'RECONCILE', errorCode: 'delivery_check_unavailable', delayMs: 3000 });
        return scheduleInbox(queueId, queued.message.chatId, 3000);
      }
      memory.retryMessage(queueId, { stage: 'SEND', errorCode: 'send_not_found', delayMs: 1500 });
      return scheduleInbox(queueId, queued.message.chatId, 1500);
    }

    const claimed = memory.claimMessage(queueId);
    if (!claimed) return;
    const entry = memory.inboxMessage(queueId);
    if (!entry) return;
    if (entry.replyText) return deliverStoredResponse(queueId, entry);

    const prepared = await prepareResponse(entry.message, queueId);
    if (prepared.status === 'SKIPPED') {
      memory.completeMessage(queueId, 'SKIPPED', prepared.reason);
      logger.info('message_outcome', { chat: shortHash(entry.message.chatId), status: 'SKIPPED', reason: prepared.reason });
      return;
    }
    if (prepared.status === 'MODEL_FAILED') {
      const attempts = Number(entry.attempts || 1);
      if (attempts < config.maxMessageAttempts) {
        const delay = Math.min(30000, 1000 * (2 ** (attempts - 1)));
        memory.retryMessage(queueId, { stage: 'PROCESS', errorCode: prepared.errorCode, delayMs: delay });
        logger.warn('message_processing_retry', { chat: shortHash(entry.message.chatId), attempt: attempts, code: prepared.errorCode });
        return scheduleInbox(queueId, entry.message.chatId, delay);
      }
      if (!prepared.mandatory) {
        memory.completeMessage(queueId, 'FAILED', prepared.errorCode);
        return;
      }
      prepared.status = 'RESPONSE_GENERATED';
      prepared.replyText = 'I received your message, but my response service is having trouble. Please try again shortly.';
      prepared.meta = {
        message: entry.message,
        senderIds: [entry.message.senderId, entry.message.senderAltId].filter(Boolean),
        kind: prepared.kind,
        chatId: prepared.chatId,
        decision: prepared.decision,
        generatedAt: Date.now(),
        modelMetrics: null
      };
    }
    memory.storeResponse(queueId, { replyText: prepared.replyText, meta: prepared.meta });
    return deliverStoredResponse(queueId, memory.inboxMessage(queueId));
  }

  function resumePending() {
    const entries = memory.pendingMessages();
    for (const entry of entries) {
      scheduleInbox(entry.id, entry.message.chatId, Math.max(0, Number(entry.nextAttemptAt || 0) - Date.now()));
    }
    return entries.length;
  }

  async function handleWebhook(req, res, token) {
    if (!safeEqual(token, config.webhookToken)) return json(res, 401, { error: 'unauthorized' });
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      return json(res, 413, { error: error.message });
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: 'invalid json' });
    }
    const messages = parseUpsert(payload);
    const accepted = [];
    let duplicates = 0;
    let selfSent = 0;
    try {
      for (const message of messages) {
        const key = messageIdempotencyKey(message, config.evolutionInstance);
        if (memory.isProcessed(key)) {
          duplicates++;
          continue;
        }
        if (message.fromMe) {
          memory.completeMessage(key, 'SKIPPED', 'self_sent');
          selfSent++;
          continue;
        }
        const result = memory.acceptMessage(key, message, config.maxInboxPending);
        if (result.accepted) accepted.push({ key, chatId: message.chatId });
        else duplicates++;
      }
    } catch (error) {
      logger.error('webhook_persist_failed', { code: safeErrorCode(error), parsed: messages.length });
      for (const item of accepted) enqueueInbox(item.key, item.chatId);
      return json(res, 503, { error: 'message could not be durably queued' });
    }

    // Ack only after every accepted message is persisted for crash recovery.
    json(res, 200, { ok: true, accepted: accepted.length, duplicates, selfSent });
    logger.info('webhook_received', {
      event: typeof payload?.event === 'string' ? payload.event : 'unknown',
      instance: typeof payload?.instance === 'string' ? payload.instance : 'unknown',
      parsed: messages.length,
      accepted: accepted.length,
      duplicates,
      selfSent,
      queueDepth: memory.pendingMessages().length
    });
    for (const item of accepted) enqueueInbox(item.key, item.chatId);
    return undefined;
  }

  async function handleQr(res, token, wantImage) {
    return handleQrWithToken(res, token, wantImage, config.adminToken);
  }

  async function handleQrWithToken(res, token, wantImage, expectedToken) {
    if (!expectedToken || !safeEqual(token, expectedToken)) return json(res, 401, { error: 'unauthorized' });
    let payload;
    try {
      payload = await evolution.qr();
    } catch (error) {
      return json(res, 502, { error: error.message });
    }
    if (wantImage) {
      if (!payload?.base64) return json(res, 404, { error: 'no qr available' });
      const buffer = Buffer.from(String(payload.base64).split(',').pop(), 'base64');
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': buffer.length,
        'cache-control': 'no-store, no-cache, must-revalidate',
        pragma: 'no-cache',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff'
      });
      return res.end(buffer);
    }
    return json(res, 200, { code: payload?.code ?? null, pairingCode: payload?.pairingCode ?? null, count: payload?.count ?? null });
  }

  function handlePairPage(res, token, expectedToken) {
    if (!expectedToken || !safeEqual(token, expectedToken)) return json(res, 401, { error: 'unauthorized' });
    const scriptToken = JSON.stringify(expectedToken).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Pair Hector with WhatsApp</title>
  <style>
    :root{color-scheme:dark;font:16px system-ui,sans-serif;background:#111827;color:#f9fafb}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box}
    main{width:min(100%,420px);text-align:center;background:#1f2937;border-radius:20px;padding:28px;box-sizing:border-box}
    h1{margin:0 0 12px;font-size:1.5rem}
    p{line-height:1.5;color:#d1d5db}
    img{display:block;width:min(100%,340px);aspect-ratio:1;margin:20px auto;background:#fff;border-radius:8px;image-rendering:pixelated}
    #status{font-size:.9rem;color:#9ca3af}
  </style>
</head>
<body>
  <main>
    <h1>Pair Hector</h1>
    <p>On your phone, open WhatsApp → Linked devices → Link a device, then scan this code. It refreshes automatically while this page is open.</p>
    <img id="qr" alt="Current WhatsApp pairing QR code">
    <p id="status" aria-live="polite">Loading a fresh QR…</p>
  </main>
  <script>
    const token=${scriptToken};
    const qr=document.getElementById('qr');
    const status=document.getElementById('status');
    function refreshQr(){qr.src='/pair.png/'+encodeURIComponent(token)+'?v='+Date.now()}
    qr.addEventListener('load',()=>status.textContent='QR refreshed. Scan the current code now.');
    qr.addEventListener('error',()=>status.textContent='Could not refresh the QR. Keep this page open and it will retry.');
    refreshQr();
    setInterval(refreshQr,8000);
  </script>
</body>
</html>`;
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store, no-cache, must-revalidate',
      pragma: 'no-cache',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    });
    return res.end(html);
  }

  async function requireAdmin(req, res) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!safeEqual(token, config.adminToken)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  /** Groups known to Evolution, with their subject names, for name-based lookup. */
  async function listGroupsWithNames() {
    return groupDirectory.list();
  }

  async function adminGroups(res, kind) {
    const merged = new Map();
    const chats = memory.chats().filter(chat => (kind ? chat.kind === kind : true));
    for (const chat of chats) {
      merged.set(chat.id, {
        id: chat.id,
        name: chat.name || null,
        kind: chat.kind,
        enabled: chat.enabled !== false,
        mode: chat.mode || null,
        persona: chat.persona || null,
        probability: chat.probability ?? null,
        context: chat.context || null,
        publicContext: chat.publicContext || null,
        messages: (chat.messages || []).length,
        replies: (chat.replies || []).length,
        lastReplyAt: chat.lastReplyAt || null
      });
    }
    // Also list groups the account belongs to, so they can be enabled before
    // anyone has posted in them.
    if (kind !== 'dm') {
      try {
        const list = await listGroupsWithNames();
        for (const group of list) {
          const id = group?.id || group?.jid;
          if (!id) continue;
          const subject = group?.subject || group?.name || null;
          const existing = merged.get(id);
          if (existing) {
            // Keep local settings, but fill in a name we have not learned yet.
            if (!existing.name && subject) existing.name = subject;
            continue;
          }
          merged.set(id, {
            id,
            name: group?.subject || group?.name || null,
            kind: 'group',
            enabled: memory.settings(id, 'group').enabled !== false,
            mode: memory.settings(id, 'group').mode || null,
            persona: memory.settings(id, 'group').persona || null,
            probability: memory.settings(id, 'group').probability ?? null,
            messages: 0,
            replies: 0,
            lastReplyAt: null
          });
        }
      } catch (error) {
        logger.warn('group_list_failed', { error: error.message });
      }
    }
    json(res, 200, { chats: [...merged.values()] });
  }

  async function adminUpdateGroup(req, res, chatId) {
    let patch = {};
    try {
      const raw = await readBody(req, 64 * 1024);
      if (raw) patch = JSON.parse(raw);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
    const allowed = ['enabled', 'mode', 'persona', 'probability', 'name', 'contextMessages', 'context', 'publicContext'];
    const clean = {};
    for (const key of allowed) {
      if (patch[key] !== undefined) clean[key] = patch[key];
    }
    if (clean.mode && !['never', 'mention', 'question', 'addressed', 'active', 'always'].includes(clean.mode)) {
      return json(res, 400, { error: 'invalid mode' });
    }
    if (clean.probability !== undefined && (clean.probability < 0 || clean.probability > 1)) {
      return json(res, 400, { error: 'probability must be between 0 and 1' });
    }
    if (clean.contextMessages !== undefined && (clean.contextMessages < 0 || clean.contextMessages > 200)) {
      return json(res, 400, { error: 'contextMessages must be between 0 and 200' });
    }
    const settings = memory.updateSettings(chatId, clean);
    logger.info('settings_updated', { chat: shortHash(chatId), enabled: settings.enabled, mode: settings.mode });
    json(res, 200, { ok: true, settings });
  }

  const handler = async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        let whatsapp = 'unknown';
        try {
          const state = await evolution.connectionState();
          whatsapp = state?.instance?.state ?? 'unknown';
        } catch {
          whatsapp = 'unreachable';
        }
        return json(res, 200, {
          ok: true,
          instance: config.evolutionInstance,
          model: config.model,
          whatsapp
        });
      }

      if (req.method === 'POST' && pathname.startsWith('/webhook/')) {
        return await handleWebhook(req, res, decodeURIComponent(pathname.slice('/webhook/'.length)));
      }

      if (req.method === 'GET' && pathname.startsWith('/qr.png/')) {
        return await handleQr(res, decodeURIComponent(pathname.slice('/qr.png/'.length)), true);
      }

      if (req.method === 'GET' && pathname.startsWith('/pair.png/')) {
        return await handleQrWithToken(res, decodeURIComponent(pathname.slice('/pair.png/'.length)), true, config.qrLinkToken);
      }

      if (req.method === 'GET' && pathname.startsWith('/pair/')) {
        return handlePairPage(res, decodeURIComponent(pathname.slice('/pair/'.length)), config.qrLinkToken);
      }

      if (req.method === 'GET' && pathname.startsWith('/qr/')) {
        return await handleQr(res, decodeURIComponent(pathname.slice('/qr/'.length)), false);
      }

      if (pathname.startsWith('/admin/')) {
        if (!(await requireAdmin(req, res))) return undefined;
        if (req.method === 'GET' && pathname === '/admin/groups') return adminGroups(res, 'group');
        if (req.method === 'GET' && pathname === '/admin/chats') return adminGroups(res, 'dm');
        if (req.method === 'GET' && pathname === '/admin/personas') return json(res, 200, { personas: listPersonas() });
        if (req.method === 'POST' && pathname === '/admin/roast') {
          let body;
          try {
            const raw = await readBody(req, 64 * 1024);
            body = raw ? JSON.parse(raw) : {};
          } catch (error) {
            return json(res, 400, { error: error.message });
          }
          if (!body.chat) return json(res, 400, { error: 'chat is required' });
          if (!body.target) return json(res, 400, { error: 'target is required' });
          const resolvedChat = await resolveChat(body.chat);
          if (!resolvedChat.id) {
            if (resolvedChat.matches.length > 1) {
              return json(res, 409, { error: 'multiple chats matched', matches: resolvedChat.matches });
            }
            return json(res, 404, { error: 'no chat matched that reference' });
          }
          const chatId = resolvedChat.id;
          const participant = await resolveParticipant(chatId, body.target);
          const persona = resolvePersona(body.persona || config.persona || config.personaId);
          const instruction = [
            `Write a short, funny, savage message for ${body.target} in the WhatsApp group "${body.chat}".`,
            body.note ? `The joke you must land: ${body.note}` : 'Make it as cutting and funny as you can.',
            'Address them by name. Keep it to one or two sentences. Plain text, no markdown.',
            'Roast their behaviour and choices, never their race, religion, family, health or nationality. Keep it verbal banter, no threats and no private information.',
            'Output only the message text.'
          ].join(' ');
          try {
            const text = await brain.complete({
              system: `${persona.text}\n\n${instruction}`,
              user: 'Write it.'
            });
            const options = participant ? { mentioned: [participant.participant] } : undefined;
            await evolution.sendText(chatId, text, options);
            logger.info('roast_sent', { chat: shortHash(chatId), target: body.target, mentioned: Boolean(participant) });
            return json(res, 200, { ok: true, chat: chatId, target: body.target, mentioned: participant?.participant ?? null, text });
          } catch (error) {
            logger.error('roast_failed', { error: error.message });
            return json(res, 502, { error: error.message });
          }
        }
        if (req.method === 'POST' && pathname.endsWith('/context-refresh') && pathname.startsWith('/admin/groups/')) {
          const chatId = decodeURIComponent(pathname.slice('/admin/groups/'.length, -'/context-refresh'.length));
          const records = await fetchHistory(chatId, 80);
          const transcript = records
            .filter(entry => entry.text)
            .map(entry => `${entry.name || 'someone'}: ${entry.text}`)
            .slice(-40)
            .join('\n');
          if (!transcript) return json(res, 404, { error: 'no recent messages to summarise' });
          try {
            const note = await brain.complete({
              system: 'You write short operational notes about a chat. Plain text, two sentences maximum, no lists, no quotes, no preamble.',
              user: `Chat: ${chatId}\n\nRecent messages:\n${transcript}\n\nWrite a note describing what this chat is currently about and what an assistant should know to be useful in it.`
            });
            memory.updateSettings(chatId, { context: note.trim() }, 'group');
            logger.info('context_refreshed', { chat: shortHash(chatId) });
            return json(res, 200, { ok: true, context: note.trim() });
          } catch (error) {
            logger.error('context_refresh_failed', { error: error.message });
            return json(res, 502, { error: error.message });
          }
        }
        if (req.method === 'POST' && pathname === '/admin/groups/bulk') {
          let body;
          try {
            const raw = await readBody(req, 32 * 1024);
            body = raw ? JSON.parse(raw) : {};
          } catch (error) {
            return json(res, 400, { error: error.message });
          }
          const patch = {};
          if (body.enabled !== undefined) patch.enabled = body.enabled;
          if (body.mode !== undefined) patch.mode = body.mode;
          if (body.persona !== undefined) patch.persona = body.persona;
          if (body.probability !== undefined) patch.probability = body.probability;
          if (body.mode && !['never', 'mention', 'question', 'addressed', 'active', 'always'].includes(body.mode)) {
            return json(res, 400, { error: 'invalid mode' });
          }
          if (!Object.keys(patch).length) return json(res, 400, { error: 'nothing to change' });
          // Always refresh first: acting on a cached list could target groups
          // this account is no longer in.
          const groups = await listGroupsWithNames({ force: true });
          let updated = 0;
          for (const group of groups) {
            memory.updateSettings(group.id, patch, 'group');
            updated += 1;
          }
          logger.info('groups_bulk_updated', { count: updated, mode: patch.mode ?? null, enabled: patch.enabled ?? null });
          return json(res, 200, { ok: true, updated, mode: patch.mode ?? null, enabled: patch.enabled ?? null });
        }
        if (req.method === 'POST' && pathname === '/admin/group-by-name') {
          let body;
          try {
            const raw = await readBody(req, 32 * 1024);
            body = raw ? JSON.parse(raw) : {};
          } catch (error) {
            return json(res, 400, { error: error.message });
          }
          if (!body.name) return json(res, 400, { error: 'name is required' });
          const needle = String(body.name).toLowerCase();
          const known = await listGroupsWithNames();
          const matches = known.filter(group => String(group.name || '').toLowerCase().includes(needle));
          if (!matches.length) return json(res, 404, { error: 'no group matched that name' });
          if (matches.length > 1 && !body.exact) {
            return json(res, 409, { error: 'multiple groups matched', matches });
          }
          const target = matches[0];
          const patch = {};
          if (body.enabled !== undefined) patch.enabled = body.enabled;
          if (body.mode !== undefined) patch.mode = body.mode;
          if (body.persona !== undefined) patch.persona = body.persona;
          if (body.probability !== undefined) patch.probability = body.probability;
          const settings = memory.updateSettings(target.id, patch, 'group');
          logger.info('group_enabled_by_name', { chat: shortHash(target.id), name: target.name, mode: settings.mode });
          return json(res, 200, { ok: true, group: { id: target.id, name: target.name }, settings });
        }
        if (req.method === 'POST' && pathname === '/admin/persona') {
          let body;
          try {
            const raw = await readBody(req, 32 * 1024);
            body = raw ? JSON.parse(raw) : {};
          } catch (error) {
            return json(res, 400, { error: error.message });
          }
          if (!body.character) return json(res, 400, { error: 'character is required' });
          try {
            const compiled = await compilePersona({
              character: body.character,
              notes: body.notes,
              complete: args => brain.complete(args)
            });
            const saved = saveCustom(compiled);
            logger.info('persona_compiled', { id: saved.id, name: saved.name });
            return json(res, 200, { ok: true, persona: saved });
          } catch (error) {
            logger.error('persona_compile_failed', { error: error.message });
            return json(res, 502, { error: error.message });
          }
        }
        if (req.method === 'DELETE' && pathname.startsWith('/admin/persona/')) {
          const id = decodeURIComponent(pathname.slice('/admin/persona/'.length));
          const removed = deleteCustom(id);
          return json(res, removed ? 200 : 404, { ok: removed });
        }
        if (req.method === 'POST' && pathname.startsWith('/admin/groups/')) {
          return await adminUpdateGroup(req, res, decodeURIComponent(pathname.slice('/admin/groups/'.length)));
        }
        return json(res, 404, { error: 'not found' });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      logger.error('request_failed', { path: safePath(pathname), code: safeErrorCode(error) });
      if (!res.headersSent) return json(res, 500, { error: 'internal error' });
      return undefined;
    }
  };
  handler.resumePending = resumePending;
  return handler;
}

module.exports = { createHandler, safeEqual };
