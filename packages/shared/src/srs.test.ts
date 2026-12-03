import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SRS_CONFIG } from './constants/index.js';
import { isSrsMastered, scheduleSrsReview, type SrsProgressState, type SrsRating } from './srs.js';

const start = new Date('2026-01-01T12:00:00.000Z');
const fresh = (): SrsProgressState => ({ repetitions: 0, consecutiveCorrect: 0, totalAttempts: 0, totalCorrect: 0, totalIncorrect: 0, priorityScore: SRS_CONFIG.NEW_QUESTION_PRIORITY, lastAttemptAt: null, nextReviewAt: null });

describe('SRS scheduler', () => {
  it('starts fresh state and distinguishes each first rating', () => {
    const outputs = (['AGAIN', 'HARD', 'GOOD', 'EASY'] as SrsRating[]).map(r => scheduleSrsReview(null, r, start));
    assert.deepEqual(outputs.map(x => [x.intervalDays, x.totalCorrect, x.totalIncorrect]), [[1,0,1],[1,1,0],[1,1,0],[3,1,0]]);
    assert.equal(outputs[0]!.consecutiveCorrect, 0);
    assert.equal(outputs[1]!.consecutiveCorrect, 1);
    assert.ok(outputs[1]!.priorityScore > outputs[2]!.priorityScore);
    assert.ok(outputs[2]!.priorityScore > outputs[3]!.priorityScore);
    assert.equal(outputs[3]!.nextReviewAt, '2026-01-04T12:00:00.000Z');
  });
  it('progresses through configured intervals and caps at sixty days', () => {
    let state = fresh(); const seen: number[] = [];
    for (let i=0; i<8; i++) { const result = scheduleSrsReview(state, 'GOOD', start); seen.push(result.intervalDays); state=result; }
    assert.deepEqual(seen, [1,3,7,14,30,60,60,60]);
  });
  it('counts errors, resets streak, regresses repetition, then recovers', () => {
    let state = fresh();
    state = scheduleSrsReview(state, 'GOOD', start);
    state = scheduleSrsReview(state, 'AGAIN', new Date('2026-01-02T12:00:00Z'));
    const actualIntervalDays = (Date.parse(state.nextReviewAt!) - Date.parse('2026-01-02T12:00:00.000Z')) / (24 * 60 * 60 * 1000);
    assert.deepEqual([state.totalAttempts,state.totalCorrect,state.totalIncorrect,state.consecutiveCorrect,state.repetitions,actualIntervalDays],[2,1,1,0,0,1]);
    state = scheduleSrsReview(state, 'GOOD', new Date('2026-01-03T12:00:00Z'));
    assert.equal(state.consecutiveCorrect,1); assert.equal(state.repetitions,1);
  });
  it('uses inactivity and errors in bounded priority; errors raise attention priority', () => {
    const p = { ...fresh(), lastAttemptAt: start.toISOString(), totalAttempts: 1, totalIncorrect: 1, priorityScore: 5 };
    const later = scheduleSrsReview(p, 'GOOD', new Date('2026-01-05T12:00:00Z'));
    const again = scheduleSrsReview(p, 'AGAIN', new Date('2026-01-05T12:00:00Z'));
    assert.equal(later.priorityScore, 4.25);
    assert.equal(again.priorityScore, 5);
    assert.ok(again.priorityScore > later.priorityScore, 'erros aumentam a prioridade de atenção');
    assert.ok(again.priorityScore >= SRS_CONFIG.MIN_PRIORITY_SCORE);
    const max = scheduleSrsReview({ ...p, totalIncorrect: 100, totalAttempts: 100 }, 'GOOD', new Date('2026-02-01T12:00:00Z'));
    assert.equal(max.priorityScore, SRS_CONFIG.MAX_PRIORITY_SCORE);
    const min = scheduleSrsReview(fresh(), 'EASY', start);
    assert.equal(min.priorityScore, SRS_CONFIG.MIN_PRIORITY_SCORE);
  });
  it('defines mastery and keeps mastered questions scheduled', () => {
    let state = fresh();
    for(let i=0;i<3;i++) { const at = state.nextReviewAt ? new Date(state.nextReviewAt) : start; state=scheduleSrsReview(state,'GOOD',at); }
    assert.equal(isSrsMastered(state), true);
    assert.equal(state.nextReviewAt, '2026-01-12T12:00:00.000Z');
    assert.equal(isSrsMastered({ ...state, consecutiveCorrect: 2 }), false);
  });
  it('is immutable, deterministic and validates dates', () => {
    const input=fresh(); const before={...input};
    assert.deepEqual(scheduleSrsReview(input,'HARD',start),scheduleSrsReview(input,'HARD',start));
    assert.deepEqual(input,before);
    assert.throws(()=>scheduleSrsReview(input,'GOOD',new Date(NaN)),RangeError);
  });
});


