const test = require('node:test');
const assert = require('node:assert/strict');
const { matchCast, resolveCast, resolveAddressRules, isKingNumber } = require('../personality/cast');

test('cast members are matched loosely on spelling', () => {
  assert.equal(matchCast('Naazeem').id, 'naazeem');
  assert.equal(matchCast('Nazeem').id, 'naazeem');
  assert.equal(matchCast('zaaki').id, 'zaakirah');
  assert.equal(matchCast('Woody').id, 'dawood');
  assert.equal(matchCast('Dawud').id, 'dawood');
  assert.equal(matchCast('Fatima').id, 'fatima');
  assert.equal(matchCast('David Nkana').id, 'david');
});

test('unknown people get no cast member', () => {
  assert.equal(matchCast('Sarah'), null);
  assert.equal(matchCast(''), null);
});

test('the speaker rule is selected from the sender name', () => {
  const cast = resolveCast({ speakerName: 'Naazeem', text: 'hello' });
  assert.equal(cast.speaker.id, 'naazeem');
  assert.match(cast.rules, /Supreme Leader or Master Naazeem/);
});

test('Naazeem receives the requested courtier address and theatrical regime banter', () => {
  const rules = resolveCast({ speakerName: 'Naazeem', text: 'hello' }).rules;
  assert.match(rules, /Supreme Leader or Master Naazeem/);
  assert.match(rules, /theatrical running joke/);
  assert.match(rules, /give it tactfully/);
});

test('zaakirah gets playful bluntness without a nickname label', () => {
  const cast = resolveCast({ speakerName: 'Zaaki', text: 'hi' });
  assert.match(cast.rules, /playful and blunt/);
});

test('dawood stays easy to tease', () => {
  const cast = resolveCast({ speakerName: 'Dawood', text: 'hi' });
  assert.match(cast.rules, /easy to tease/);
});

test('fatima is always treated nicely', () => {
  const cast = resolveCast({ speakerName: 'Fatima', text: 'hi' });
  assert.match(cast.rules, /genuinely warm and kind/);
  assert.match(cast.rules, /No sarcasm/);
});

test('a display name alone does not grant King status', () => {
  const cast = resolveCast({ speakerName: 'David', text: 'hi' });
  assert.doesNotMatch(cast.rules, /Your Majesty/);
  assert.equal(resolveAddressRules({ speakerId: '', speakerName: 'David' }), null);
  assert.equal(resolveAddressRules({ speakerId: '', speakerName: 'Naazeem' }), null);
});

test('only the configured David number receives the King address, in both phone formats', () => {
  for (const number of ['+27747778886', '0747778886', '27747778886@s.whatsapp.net']) {
    assert.equal(isKingNumber(number), true);
    assert.match(resolveAddressRules({ speakerId: number }), /King David/);
    assert.match(resolveCast({ speakerId: number }).rules, /Your Majesty/);
  }
  assert.equal(isKingNumber('+27747778887'), false);
  assert.equal(resolveAddressRules({ speakerId: '+27747778887', speakerName: 'David' }), null);
});

test('malformed phone strings and untrusted JID domains never grant King status', () => {
  for (const value of [
    'name27747778886',
    '27747778886@evil.example',
    '+27747778886@evil.example',
    '27747778886:device@s.whatsapp.net'
  ]) {
    assert.equal(isKingNumber(value), false, value);
    assert.equal(resolveAddressRules({ speakerId: value, speakerName: 'David' }), null, value);
  }
});

test('someone named in the message also brings their rules', () => {
  const cast = resolveCast({ speakerName: 'Sarah', text: 'what should we tell Naazeem?' });
  assert.equal(cast.speaker, null);
  assert.equal(cast.mentioned.length, 1);
  assert.equal(cast.mentioned[0].id, 'naazeem');
});

test('everyone else falls back to the default', () => {
  const cast = resolveCast({ speakerName: 'Sarah', text: 'morning' });
  assert.match(cast.rules, /no special treatment/i);
});
