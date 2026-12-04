import { isAttacked } from './rules.js';
const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
/**
 * After the move, a knight or better stands where the opponent can take it and nothing defends it.
 * That is the "sacrifice" half of a brilliant move; the engine score decides whether it works.
 */
export function offeredSacrifice(pos, sq) {
    const piece = pos.board[sq];
    if (!piece || piece.t === 'k' || PIECE_VALUE[piece.t] < 3)
        return false;
    const enemy = piece.c === 'w' ? 'b' : 'w';
    return isAttacked(pos, sq, enemy) && !isAttacked(pos, sq, piece.c);
}
/** Chess.com's win-probability curve, from centipawns to a percentage. */
export function winPercent(cp) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
/** How closely a move matched the engine's best, as a percentage. */
export function accuracyFor(bestScore, playedScore) {
    const drop = Math.max(0, winPercent(bestScore) - winPercent(playedScore));
    return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * drop) - 3.1669));
}
/** Label one move the way a game review does. */
export function gradeMove(input) {
    if (input.isMate)
        return 'best';
    if (input.isBook)
        return 'book';
    if (input.isBest) {
        if (input.sacrifice && input.bestScore >= -60 && input.gap >= 150)
            return 'brilliant';
        if (input.gap >= 150 && input.bestScore >= -60)
            return 'great';
        return 'best';
    }
    // A winning chance was there and the move let it go.
    if (input.bestScore >= 200 && input.playedScore <= 50)
        return 'miss';
    const loss = Math.max(0, input.bestScore - input.playedScore);
    if (loss <= 20)
        return 'excellent';
    if (loss <= 50)
        return 'good';
    if (loss <= 100)
        return 'inaccuracy';
    if (loss <= 250)
        return 'mistake';
    return 'blunder';
}
