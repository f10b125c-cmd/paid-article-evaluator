import test from 'node:test';
import assert from 'node:assert/strict';
import { sortByScoreBand, sortCards } from '../src/app/public/sort-cards.mjs';

const articles = [
  { title: '低点・高額', score: 40, price: 2800 },
  { title: '高点・低額', score: 90, price: 500 },
  { title: '未評価・安価', score: null, price: 300 },
  { title: '中点・価格不明', score: 70, price: null },
  { title: '高点・中額', score: 90, price: 900 },
];
const scoreOf = item => item.score;
const priceOf = item => item.price;

test('sorts items within a date into high, middle, low, then unrated score bands', () => {
  assert.deepEqual(sortByScoreBand(articles, scoreOf).map(item => item.title), [
    '高点・低額', '高点・中額', '中点・価格不明', '低点・高額', '未評価・安価',
  ]);
  const boundaries = [
    { title: '80点', score: 80 }, { title: '79点', score: 79 },
    { title: '51点', score: 51 }, { title: '50点', score: 50 },
  ];
  assert.deepEqual(sortByScoreBand(boundaries, scoreOf).map(item => item.title), [
    '80点', '79点', '51点', '50点',
  ]);
});

test('sorts overall scores high to low and keeps missing scores last', () => {
  assert.deepEqual(sortCards(articles, 'score-desc', { scoreOf, priceOf }).map(item => item.title), [
    '高点・低額', '高点・中額', '中点・価格不明', '低点・高額', '未評価・安価',
  ]);
});

test('sorts overall scores low to high and keeps missing scores last', () => {
  assert.deepEqual(sortCards(articles, 'score-asc', { scoreOf, priceOf }).map(item => item.title), [
    '低点・高額', '中点・価格不明', '高点・低額', '高点・中額', '未評価・安価',
  ]);
});

test('sorts prices in both directions and keeps unknown prices last', () => {
  assert.deepEqual(sortCards(articles, 'price-asc', { scoreOf, priceOf }).map(item => item.title), [
    '未評価・安価', '高点・低額', '高点・中額', '低点・高額', '中点・価格不明',
  ]);
  assert.deepEqual(sortCards(articles, 'price-desc', { scoreOf, priceOf }).map(item => item.title), [
    '低点・高額', '高点・中額', '高点・低額', '未評価・安価', '中点・価格不明',
  ]);
});

test('preserves source order for ties and does not mutate the source list', () => {
  const input = [articles[4], articles[1], articles[0]];
  assert.deepEqual(sortCards(input, 'score-desc', { scoreOf }).map(item => item.title), [
    '高点・中額', '高点・低額', '低点・高額',
  ]);
  assert.deepEqual(input, [articles[4], articles[1], articles[0]]);
});

test('returns original order for the default and unknown sort modes', () => {
  assert.deepEqual(sortCards(articles, 'original').map(item => item.title), articles.map(item => item.title));
  assert.deepEqual(sortCards(articles, 'unsupported').map(item => item.title), articles.map(item => item.title));
});
