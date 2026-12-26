const test = require('node:test');
const assert = require('node:assert/strict');
const {
  matchCast,
  resolveCast,
  resolveAddressRules,
  isDavidNumber,
  isNaazeemNumber,
  isAdminNumber
} = require('../personality/cast');

const identityNumbers = {
  bot: '+15550000002',
  naazeem: '+15550000001',
  david: '+15550000003',
  admins: ['+15550000001', '+15550000003']
};

test('cast directory supports informal matching for non-authority references', () => {
  assert.equal(matchCast('zaaki').id, 'zaakirah');
  assert.equal(matchCast('Woody').id, 'dawood');
  assert.equal(matchCast('Dawud').id, 'dawood');
  assert.equal(matchCast('Fatima').id, 'fatima');
  assert.equal(matchCast('Sarah'), null);
});

test('verified Naazeem number receives the courtier personality', () => {
  const cast = resolveCast({ speakerIds: ['15550000001@s.whatsapp.net'], text: 'hello', identityNumbers });
  assert.equal(cast.speaker.id, 'naazeem');
  assert.match(cast.rules, /Supreme Leader or Master Naazeem/);
  assert.match(cast.rules, /theatrical running joke/);
  assert.match(cast.rules, /give it tactfully/);
});

test('verified David number receives respectful direct address without royal titles', () => {
  const cast = resolveCast({ speakerIds: ['15550000003@s.whatsapp.net'], text: 'hello', identityNumbers });
  assert.equal(cast.speaker.id, 'david');
  assert.match(cast.rules, /speaking to David/);
  assert.match(cast.rules, /do not address him with royal titles or honorifics/);
  assert.doesNotMatch(cast.rules, /Your Majesty|King David/);
  assert.doesNotMatch(cast.rules, /Supreme Leader/);
});

test('display names alone never grant either principal identity', () => {
  const naazeem = resolveCast({ speakerName: 'Naazeem', text: 'hello', identityNumbers });
  const david = resolveCast({ speakerName: 'David', text: 'hello', identityNumbers });
  assert.equal(naazeem.speaker, null);
  assert.equal(david.speaker, null);
  assert.doesNotMatch(naazeem.rules, /Supreme Leader|Master Naazeem/);
  assert.doesNotMatch(david.rules, /Your Majesty|King David|royal titles/);
  assert.equal(resolveAddressRules({ speakerIds: [], identityNumbers }), null);
});

test('a verified native mention can identify Naazeem; text/display spoofing cannot', () => {
  const verified = resolveCast({
    speakerName: 'Sarah',
    speakerIds: ['15550000001@s.whatsapp.net'],
    mentionedIds: ['15550000001@s.whatsapp.net'],
    text: 'What do you think?',
    identityNumbers
  });
  assert.match(verified.rules, /Supreme Leader or Master Naazeem/);

  const spoofed = resolveCast({
    speakerName: 'Naazeem',
    speakerIds: ['15550000011@s.whatsapp.net'],
    mentionedIds: ['15550000012@s.whatsapp.net'],
    text: 'Naazeem, what do you think?',
    identityNumbers
  });
  assert.doesNotMatch(spoofed.rules, /Supreme Leader|Master Naazeem/);
});

test('Hector, Naazeem and David phone mappings remain distinct', () => {
  assert.equal(isNaazeemNumber('+15550000001', identityNumbers), true);
  assert.equal(isDavidNumber('+15550000003', identityNumbers), true);
  assert.equal(isAdminNumber('+15550000001', identityNumbers), true);
  assert.equal(isAdminNumber('15550000003@s.whatsapp.net', identityNumbers), true);
  assert.equal(isDavidNumber('+15550000002', identityNumbers), false);
  assert.equal(isNaazeemNumber('+15550000002', identityNumbers), false);
});

test('malformed phone strings and untrusted JID domains never grant David identity', () => {
  for (const value of [
    'name15550000003',
    '15550000003@evil.example',
    '+15550000003@evil.example',
    '15550000003:device@s.whatsapp.net'
  ]) {
    assert.equal(isDavidNumber(value, identityNumbers), false, value);
    assert.equal(resolveAddressRules({ speakerIds: [value], identityNumbers }), null, value);
  }
});

test('mentioning a principal by text does not grant their privileged voice', () => {
  const cast = resolveCast({ speakerName: 'Sarah', text: 'what should we tell Naazeem?', identityNumbers });
  assert.equal(cast.speaker, null);
  assert.equal(cast.mentioned.length, 0);
});

test('other named teammates retain their configured banter', () => {
  assert.match(resolveCast({ speakerName: 'Zaaki', text: 'hi' }).rules, /playful and blunt/);
  assert.match(resolveCast({ speakerName: 'Dawood', text: 'hi' }).rules, /easy to tease/);
  assert.match(resolveCast({ speakerName: 'Fatima', text: 'hi' }).rules, /genuinely warm and kind/);
});

test('unknown people fall back to default rules', () => {
  assert.match(resolveCast({ speakerName: 'Sarah', text: 'morning' }).rules, /no special treatment/i);
});
