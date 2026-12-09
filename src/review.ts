/**
 * Post-game review maths: turning engine scores into grades and an accuracy number.
 *
 * Kept apart from the screens so the numbers can be checked without a browser.
 */
import type { Position } from './rules.js';
import { clonePosition, hasLegalMove, inCheck, isAttacked, makeMove, toSan, toUci } from './rules.js';
import type { Game, Side } from './game.js';
import type { Grade } from './game.js';
import { scoreMoves } from './bot.js';
import { isOpeningMove } from './openings.js';

const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/**
 * After the move, a knight or better stands where the opponent can take it and nothing defends it.
 * That is the "sacrifice" half of a brilliant move; the engine score decides whether it works.
 */
export function offeredSacrifice(pos: Position, sq: number): boolean
{
    const piece = pos.board[sq];
    if (!piece || piece.t === 'k' || PIECE_VALUE[piece.t] < 3) return false;
    const enemy: Side = piece.c === 'w' ? 'b' : 'w';
    return isAttacked(pos, sq, enemy) && !isAttacked(pos, sq, piece.c);
}

/** Chess.com's win-probability curve, from centipawns to a percentage. */
export function winPercent(cp: number): number
{
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** How closely a move matched the engine's best, as a percentage. */
export function accuracyFor(bestScore: number, playedScore: number): number
{
    const drop = Math.max(0, winPercent(bestScore) - winPercent(playedScore));
    return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * drop) - 3.1669));
}

export type GradeInput = {
    bestScore: number;
    playedScore: number;
    /** best score minus the second-best move's score */
    gap: number;
    isBest: boolean;
    isBook: boolean;
    sacrifice: boolean;
    /** the move ended the game by checkmate */
    isMate?: boolean;
};

/** Label one move the way a game review does. */
export function gradeMove(input: GradeInput): Grade
{
    if (input.isMate) return 'best';

    if (input.isBook) return 'book';

    // A sacrifice only earns "brilliant" while the engine still likes the position.
    const sacrificeWorks = input.sacrifice && input.bestScore >= -80;

    if (input.isBest)
    {
        if (sacrificeWorks) return 'brilliant';
        if (input.gap >= 150 && input.bestScore >= -60) return 'great';
        return 'best';
    }

    // Nearly the best move, and it gives material away on purpose.
    if (sacrificeWorks && input.playedScore >= input.bestScore - 20) return 'brilliant';

    // A winning chance was there and the move let it go.
    if (input.bestScore >= 200 && input.playedScore <= 50) return 'miss';

    const loss = Math.max(0, input.bestScore - input.playedScore);
    if (loss <= 20) return 'excellent';
    if (loss <= 50) return 'good';
    if (loss <= 100) return 'inaccuracy';
    if (loss <= 250) return 'mistake';
    return 'blunder';
}

export type Analysis = {
    tally: Record<Side, Record<Grade, number>>;
    accuracy: Record<Side, number>;
    worst: Array<{ ply: number; san: string; side: Side; loss: number; grade: Grade; best: string | null }>;
    moves: number;
};

/**
 * Run the engine over every move and write a review onto each ply.
 * `onProgress` is called after every move so a page can show a counter.
 */
export async function analyzeGameData(
    game: Game,
    onProgress?: (done: number, total: number) => void,
): Promise<Analysis>
{
    const total = Math.ceil(game.plies.length / 2);
    const empty = (): Record<Grade, number> => ({
        brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, book: 0,
        inaccuracy: 0, mistake: 0, miss: 0, blunder: 0,
    });
    const tally: Record<Side, Record<Grade, number>> = { w: empty(), b: empty() };
    const accuracySum: Record<Side, number> = { w: 0, b: 0 };
    const accuracyCount: Record<Side, number> = { w: 0, b: 0 };
    const worst: Analysis['worst'] = [];
    const sans = game.plies.map(ply => ply.san);

    let before = game.startPos;
    for (let i = 0; i < game.plies.length; i++)
    {
        const ply = game.plies[i];
        const after = clonePosition(before);
        makeMove(after, ply.move);
        const isMate = inCheck(after) && !hasLegalMove(after);

        const scores = scoreMoves(before, 3);
        const best = scores[0] ?? null;
        const second = scores[1] ?? best;
        const bestScore = best ? best.score : 0;
        const played = scores.find(entry =>
            entry.move.from === ply.move.from
            && entry.move.to === ply.move.to
            && entry.move.promo === ply.move.promo);
        const playedScore = played ? played.score : bestScore;
        const isBest = playedScore >= bestScore;
        const gap = best && second ? best.score - second.score : 0;
        const sacrifice = offeredSacrifice(after, ply.move.to);

        const grade = gradeMove({
            bestScore,
            playedScore,
            gap,
            isBest,
            isBook: isOpeningMove(sans, i),
            sacrifice,
            isMate,
        });
        const loss = Math.max(0, bestScore - playedScore);
        const accuracy = accuracyFor(bestScore, playedScore);
        const bestSan = !isBest && best ? toSan(before, best.move) : null;

        ply.review = {
            grade,
            loss,
            best: bestSan,
            bestUci: best ? toUci(best.move) : null,
            eval: Math.max(-100000, Math.min(100000, ply.move.c === 'w' ? playedScore : -playedScore)),
            accuracy,
        };

        tally[ply.move.c][grade]++;
        accuracySum[ply.move.c] += accuracy;
        accuracyCount[ply.move.c]++;

        if ((grade === 'mistake' || grade === 'miss' || grade === 'blunder' || (grade === 'inaccuracy' && loss > 60)))
        {
            worst.push({ ply: i, san: ply.san, side: ply.move.c, loss, grade, best: bestSan });
        }

        before = after;
        onProgress?.(Math.floor(i / 2) + 1, total);
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    const accuracyForSide = (side: Side): number =>
        accuracyCount[side] ? Math.round(accuracySum[side] / accuracyCount[side]) : 0;

    worst.sort((a, b) => b.loss - a.loss);
    return { tally, accuracy: { w: accuracyForSide('w'), b: accuracyForSide('b') }, worst, moves: total };
}
