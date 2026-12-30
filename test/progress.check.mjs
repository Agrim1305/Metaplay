// Run: node test/progress.check.mjs
import assert from 'node:assert/strict';
import { genreCounts } from '../public/js/ui/progress.js';

const g = genreCounts([{ genres: [{ name: 'Action', slug: 'action' }, { name: 'RPG', slug: 'rpg' }] }, { genres: [{ name: 'Puzzle', slug: 'puzzle' }] }, { genres: [{ name: 'Action', slug: 'action' }] }, { genres: [] }, {}]);
assert.deepEqual(g.map((x) => [x.slug, x.count]), [['action', 2], ['puzzle', 1]], 'one genre per game, its first');

console.log('progress checks passed');
