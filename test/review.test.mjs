import assert from 'node:assert/strict';
import { positionFromFen, START_FEN } from '../js/rules.js';
import { scoreMoves } from '../js/bot.js';
import { accuracyFor, gradeMove, offeredSacrifice } from '../js/review.js';

// The engine scores every legal move, best first, with finite numbers.
const start = positionFromFen(START_FEN);
const scores = scoreMoves(start, 2);
assert.equal(scores.length, 20, 'all 20 opening moves scored');
assert.ok(scores.every(entry => Number.isFinite(entry.score)), 'scores are finite');
assert.ok(scores.every((entry, i) => i === 0 || scores[i - 1].score >= entry.score), 'sorted best first');

// Grades.
const grade = (input) => gradeMove({ bestScore: 0, playedScore: 0, gap: 0, isBest: true, isBook: false, sacrifice: false, ...input });
assert.equal(grade({}), 'best');
assert.equal(grade({ gap: 200 }), 'great');
assert.equal(grade({ gap: 200, sacrifice: true }), 'brilliant');
assert.equal(grade({ isBest: false, bestScore: 300, playedScore: 0 }), 'miss');
assert.equal(grade({ isBest: false, playedScore: -15 }), 'excellent');
assert.equal(grade({ isBest: false, playedScore: -40 }), 'good');
assert.equal(grade({ isBest: false, playedScore: -80 }), 'inaccuracy');
assert.equal(grade({ isBest: false, playedScore: -180 }), 'mistake');
assert.equal(grade({ isBest: false, playedScore: -400 }), 'blunder');
assert.equal(grade({ isBook: true }), 'book');
assert.equal(grade({ isMate: true, gap: 0 }), 'best');

// Accuracy: a perfect move is 100%, a big drop is much lower.
assert.ok(Math.abs(accuracyFor(0, 0) - 100) < 0.01);
assert.ok(accuracyFor(0, -400) < accuracyFor(0, -100));
assert.ok(accuracyFor(0, -100) < 100);

// A knight left hanging on e5 is a sacrifice offer; a defended one is not.
const hanging = positionFromFen('4k3/8/3p4/4N3/8/8/8/4K3 w - - 0 1');
const knightSq = hanging.board.findIndex(piece => piece?.t === 'n');
assert.ok(knightSq >= 0);
assert.equal(offeredSacrifice(hanging, knightSq), true);
const defended = positionFromFen('4k3/8/3p4/4N3/3P4/8/8/4K3 w - - 0 1');
assert.equal(offeredSacrifice(defended, knightSq), false);

console.log(`review checks passed · opening best score ${scores[0].score}`);
