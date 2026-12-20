const SILENT_TOKEN = '[SILENT]';

/**
 * The agent loop: lets the model request tools, run them, and answer with
 * the result. Bounded so a confused model cannot loop forever.
 */
async function runAgent({ brain, tools, toolSchemas, messages, context = {}, maxRounds = 3, mandatory = false, logger }) {
  const conversation = [...messages];
  const seenCalls = new Map();
  const toolsUsed = new Set();
  const failedTools = new Set();
  const metrics = { modelMs: 0, toolMs: 0, promptTokens: 0, completionTokens: 0, modelRounds: 0 };

  for (let round = 1; round <= maxRounds; round++) {
    const finalRound = round === maxRounds;
    // On the last round the model gets no tools, so it has to answer.
    const allowedSchemas = finalRound ? [] : (toolSchemas ?? tools.schemas);
    const allowedNames = new Set(allowedSchemas.map(schema => schema.function.name));
    const modelStartedAt = Date.now();
    const reply = await brain.chat(conversation, {
      tools: finalRound ? undefined : allowedSchemas,
      maxTokens: 2000
    });
    metrics.modelMs += Date.now() - modelStartedAt;
    metrics.modelRounds++;
    metrics.promptTokens += Number(reply.usage?.prompt_tokens || 0);
    metrics.completionTokens += Number(reply.usage?.completion_tokens || 0);
    const calls = reply.toolCalls || [];

    if (logger) {
      logger.debug('agent_round', {
        round,
        contentLength: String(reply.content || '').length,
        tools: calls.map(call => call.function?.name).join(',')
      });
    }

    if (!calls.length) {
      const answer = String(reply.content || '').trim();
      if (!answer || answer === SILENT_TOKEN) {
        return { content: null, suppressed: !mandatory, mandatory, rounds: round, toolsUsed: [...toolsUsed], failedTools: [...failedTools], metrics };
      }
      return { content: answer, rounds: round, toolsUsed: [...toolsUsed], failedTools: [...failedTools], metrics };
    }

    if (finalRound) {
      logger?.warn?.('agent_tool_call_on_final_round', { count: calls.length });
      return { content: reply.content || null, rounds: round, toolsUsed: [...toolsUsed], failedTools: [...failedTools], metrics };
    }

    conversation.push({ role: 'assistant', content: reply.content || '', tool_calls: calls });

    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = {};
      }
      const signature = `${name}:${JSON.stringify(args)}`;
      const previous = seenCalls.get(signature);

      let outcome;
      if (!allowedNames.has(name)) {
        outcome = { ok: false, error: 'tool not enabled for this message or mode' };
        failedTools.add(name || 'unknown');
        if (logger) logger.warn('agent_tool_not_enabled', { tool: name || 'unknown' });
      } else if (previous) {
        // The same call twice means the model is looping. Say so plainly.
        outcome = {
          ok: true,
          result: previous,
          note: 'This search was already run and returned the same thing. You have all the information there is. Answer the person now.'
        };
        if (logger) logger.warn('agent_repeated_tool', { tool: name });
      } else {
        const toolStartedAt = Date.now();
        outcome = await tools.execute(name, args, context);
        metrics.toolMs += Date.now() - toolStartedAt;
        if (outcome?.ok === false) failedTools.add(name);
        else toolsUsed.add(name);
        seenCalls.set(signature, outcome.result ?? outcome);
      }

      conversation.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: JSON.stringify(outcome).slice(0, 8000)
      });
    }

    conversation.push({ role: 'system', content: 'Continue only if another enabled tool is necessary; otherwise answer the person directly. Never claim a failed tool succeeded.' });
  }

  return { content: null, suppressed: !mandatory, mandatory, rounds: maxRounds, toolsUsed: [...toolsUsed], failedTools: [...failedTools], metrics };
}

module.exports = { runAgent, SILENT_TOKEN };
