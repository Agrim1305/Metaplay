// Run: node test/progress.check.mjs
import assert from 'node:assert/strict';
import { genreCounts } from '../public/js/ui/progress.js';

const g = genreCounts([{ genres: [{ name: 'Action', slug: 'action' }, { name: 'RPG', slug: 'rpg' }] }, { genres: [{ name: 'Action', slug: 'action' }] }]);
assert.deepEqual(g.map((x) => [x.slug, x.count]), [['action', 2], ['rpg', 1]]);

console.log('progress checks passed');
