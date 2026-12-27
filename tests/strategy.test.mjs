// Offline tests: symbol mapping, candidate ranking, sizing, bind nonce.
import assert from 'node:assert/strict';
import { DEADLINE_MS, FLATTEN_MS, NO_NEW_MS, rankCandidates, symbolFor, targetNotional } from '../node/bot.mjs';
import { base32, bindNonce } from '../node/bind.mjs';

// Symbol mapping matches the predicted.gg convention.
assert.equal(symbolFor('will-x-happen', 'YES', '123'), 'WILL_X_HAPPEN_YES.POLYMARKET');
const long = symbolFor('a'.repeat(120), 'NO', '999');
assert.ok(long.length <= 64 && long.endsWith('_NO.POLYMARKET'), long);

// Race window sanity: flatten before deadline, no-new before flatten.
assert.ok(NO_NEW_MS < FLATTEN_MS && FLATTEN_MS < DEADLINE_MS);

// Sizing caps.
assert.equal(targetNotional('favorite', 100000), 6000);
assert.equal(targetNotional('mid', 100000), 3000);

// Ranking: tight-book favorite ending after the deadline wins; wide spread,
// early end, untradable, and duplicate slug are all rejected.
const mk = (slug, side, volume, endsAt) => ({ slug, side, volume, endsAt, symbol: symbolFor(slug, side, slug), token: slug + side });
const contracts = [
  mk('good-fav', 'NO', 5000, DEADLINE_MS + 86400000),
  mk('good-fav', 'YES', 5000, DEADLINE_MS + 86400000),
  mk('wide-book', 'NO', 9000, DEADLINE_MS + 86400000),
  mk('ends-early', 'NO', 8000, DEADLINE_MS - 86400000),
  mk('not-tradable', 'NO', 7000, DEADLINE_MS + 86400000),
  mk('mid-one', 'YES', 6000, DEADLINE_MS + 86400000),
];
const books = new Map([
  ['good-favNO', { bid: 0.93, ask: 0.94, mid: 0.935, spread: 0.01 }],
  ['good-favYES', { bid: 0.06, ask: 0.07, mid: 0.065, spread: 0.01 }],
  ['wide-bookNO', { bid: 0.88, ask: 0.95, mid: 0.915, spread: 0.07 }],
  ['ends-earlyNO', { bid: 0.93, ask: 0.94, mid: 0.935, spread: 0.01 }],
  ['not-tradableNO', { bid: 0.93, ask: 0.94, mid: 0.935, spread: 0.01 }],
  ['mid-oneYES', { bid: 0.54, ask: 0.55, mid: 0.545, spread: 0.01 }],
]);
const tradable = new Set(contracts.map((c) => c.symbol).filter((s) => !s.startsWith('NOT_TRADABLE')));
const { favorites, mids } = rankCandidates(contracts, books, tradable, Date.now());
assert.deepEqual(favorites.map((f) => f.slug), ['good-fav']);
assert.deepEqual(mids.map((m) => m.slug), ['mid-one']);

// Price bounds: a 0.99 contract has no room left and a 0.70 is not a
// favorite yet; both stay out of the basket.
const edge = [mk('too-hot', 'NO', 4000, DEADLINE_MS + 86400000), mk('too-cool', 'NO', 3000, DEADLINE_MS + 86400000)];
const edgeBooks = new Map([
  ['too-hotNO', { bid: 0.985, ask: 0.995, mid: 0.99, spread: 0.01 }],
  ['too-coolNO', { bid: 0.695, ask: 0.705, mid: 0.70, spread: 0.01 }],
]);
const edgeRanked = rankCandidates(edge, edgeBooks, new Set(edge.map((c) => c.symbol)), Date.now());
assert.equal(edgeRanked.favorites.length, 0);

// Bind nonce shape and determinism.
assert.equal(base32(Buffer.from('f')), 'my');
assert.equal(base32(Buffer.from('fo')), 'mzxq');
const nonce = bindNonce('predicted-predictions-week-01', 'acct', 'agt_x');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce('predicted-predictions-week-01', 'acct', 'agt_x'));
assert.notEqual(nonce, bindNonce('predicted-predictions-week-01', 'acct', 'agt_y'));

console.log('all offline tests pass');
