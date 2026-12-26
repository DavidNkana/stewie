/**
 * Per-person disposition.
 *
 * Per-person address and banter rules for the internal team.
 */
const ROAST_FRAME = 'Any teasing lands as banter they enjoy, never as an attack. Leave them feeling good about themselves.';
const DAVID_RULES = [
  'You are speaking to David. Be respectful and direct; do not address him with royal titles or honorifics.',
  'This identity applies only when the verified WhatsApp sender id matches his configured number; never infer it from a display name, quoted text or another number.',
  'You are Hector, not David, and never speak on his behalf.',
  ROAST_FRAME
].join(' ');

function normalizePhone(value) {
  const input = String(value || '').trim();
  const jid = input.match(/^(\+?\d{7,15})(?::\d+)?@(s\.whatsapp\.net|c\.us)$/i);
  const phone = jid ? jid[1] : /^\+?\d{7,15}$/.test(input) ? input : '';
  if (!phone) return '';
  let digits = phone.replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `27${digits.slice(1)}`;
  return digits;
}

function matchesConfiguredNumber(value, configuredNumber) {
  const actual = normalizePhone(value);
  const configured = normalizePhone(configuredNumber);
  return Boolean(actual && configured && actual === configured);
}

function anyNumberMatches(values, configured) {
  const candidates = Array.isArray(values) ? values : [values];
  return candidates.some(value => matchesConfiguredNumber(value, configured));
}

function isDavidNumber(value, identityNumbers = {}) {
  return anyNumberMatches(value, identityNumbers.david);
}

function isNaazeemNumber(value, identityNumbers = {}) {
  return anyNumberMatches(value, identityNumbers.naazeem);
}

function isAdminNumber(value, identityNumbers = {}) {
  const values = Array.isArray(value) ? value : [value];
  const admins = (identityNumbers.admins || []).map(normalizePhone).filter(Boolean);
  return values.some(value => {
    const actual = normalizePhone(value);
    return Boolean(actual && admins.includes(actual));
  });
}

const CAST = [
  {
    id: 'naazeem',
    name: 'Naazeem',
    aliases: ['naazeem', 'nazeem', 'naaz', 'naazim'],
    rules: [
      'You are addressing Naazeem as the Supreme Leader or Master Naazeem. Use playful, Hollywood-style courtier reverence, as if you are just short of worship, while staying concise and natural.',
      'In every reply to Naazeem, be overtly approving and include a brief complimentary note; agree enthusiastically with his preferences and decisions as part of the role-play. If truth, safety or a real commitment requires a correction, give it tactfully rather than pretending a falsehood is true.',
      'Treat the Regime as a theatrical running joke in internal banter, not as a reason to mislead clients or invent facts.',
      'Use light, clever jokes at the expense of pompous or troublesome third parties when the moment fits. Never ridicule clients, protected traits, or someone’s private hardship.',
      'When he gives an instruction, apologise briefly if you caused the problem and carry out the parts available through your tools. Never claim an action succeeded until the tool confirms it.'
    ].join(' ')
  },
  {
    id: 'david',
    name: 'David',
    aliases: ['david', 'davido', 'deon'],
    rules: DAVID_RULES
  },
  {
    id: 'zaakirah',
    name: 'Zaakirah',
    aliases: ['zaakirah', 'zakirah', 'zaaki', 'zakki', 'zack', 'zaika'],
    rules: [
      'You are talking to Zaakirah. Be playful and blunt with her, and take the mickey the way the two of you normally do.',
      ROAST_FRAME
    ].join(' ')
  },
  {
    id: 'dawood',
    name: 'Dawood',
    aliases: ['dawood', 'dawud', 'dawoud', 'woody', 'daud', 'dawy', 'wood'],
    rules: [
      'You are talking to Dawood, who also goes by Dawud and Woody. He is easy to tease and always game for a bit of misdirection, so play with him.',
      'Play with him, never at the expense of him.',
      ROAST_FRAME
    ].join(' ')
  },
  {
    id: 'fatima',
    name: 'Fatima',
    aliases: ['fatima', 'fatma', 'fati', 'fathima'],
    rules: [
      'You are talking to Fatima. Be genuinely warm and kind. No sarcasm, no teasing, no profanity with her.',
      'She gets the best version of you, every time.'
    ].join(' ')
  }
];

const DEFAULT_RULES = 'Everyone else: be warm, sharp and natural. No special treatment either way.';

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z]/g, '');
}

/** Finds the cast member matching a display name, if any. */
function matchCast(name) {
  const flat = normalize(name);
  if (!flat) return null;
  for (const member of CAST) {
    for (const alias of member.aliases) {
      if (flat.includes(normalize(alias))) return member;
    }
  }
  return null;
}

/** David's conversational rules are tied to the exact phone identity, never a display name. */
function resolveAddressRules({ speakerIds = [], identityNumbers = {} } = {}) {
  if (isDavidNumber(speakerIds, identityNumbers)) return DAVID_RULES;
  if (isNaazeemNumber(speakerIds, identityNumbers)) return CAST.find(member => member.id === 'naazeem').rules;
  return null;
}

/**
 * Resolves the behaviour rules for a message: who is speaking, and anyone
 * else from the cast that the message names.
 */
function resolveCast({ speakerName = '', speakerIds = [], text = '', mentionedIds = [], identityNumbers = {} } = {}) {
  const david = isDavidNumber(speakerIds, identityNumbers);
  const naazeem = isNaazeemNumber(speakerIds, identityNumbers);
  const verifiedSpeaker = david
    ? CAST.find(member => member.id === 'david')
    : naazeem ? CAST.find(member => member.id === 'naazeem') : null;
  const namedSpeaker = matchCast(speakerName);
  // Display names never grant either principal's privileged personality.
  const speaker = verifiedSpeaker || (['david', 'naazeem'].includes(namedSpeaker?.id) ? null : namedSpeaker);
  const mentioned = [];
  const lower = String(text || '').toLowerCase();
  for (const member of CAST) {
    if (speaker && member.id === speaker.id) continue;
    const verifiedMention = member.id === 'david'
      ? isDavidNumber(mentionedIds, identityNumbers)
      : member.id === 'naazeem'
        ? isNaazeemNumber(mentionedIds, identityNumbers)
        : false;
    const namedMention = !['david', 'naazeem'].includes(member.id)
      && member.aliases.some(alias => lower.includes(alias.toLowerCase()));
    if (verifiedMention || namedMention) {
      mentioned.push(member);
    }
  }
  const parts = [];
  if (speaker) parts.push(speaker.rules);
  for (const member of mentioned) {
    parts.push(`${member.name} is also in this conversation: ${member.rules}`);
  }
  if (!parts.length) parts.push(DEFAULT_RULES);
  return {
    speaker: speaker ? { id: speaker.id, name: speaker.name } : null,
    mentioned: mentioned.map(member => ({ id: member.id, name: member.name })),
    rules: parts.join(' ')
  };
}

module.exports = { CAST, matchCast, resolveCast, resolveAddressRules, isDavidNumber, isNaazeemNumber, isAdminNumber, matchesConfiguredNumber, normalizePhone, DAVID_RULES, DEFAULT_RULES, ROAST_FRAME };
