/**
 * The standalone game review page.
 *
 * The game screen stores a finished game in localStorage and sends the browser here. This page
 * rebuilds it, runs the engine over every move and grades each one, without the game screen's
 * state or dialogs.
 */
import { Board } from './board.js';
import { applyMove, createGame, currentPosition, type Config, type Game, type Grade, type Side } from './game.js';
import { fromUci, inCheck, type Position } from './rules.js';
import { analyzeGameData, type Analysis } from './review.js';
import { applyTheme, themeOf } from './themes.js';
import { pieceSvg } from './piece-art.js';

type StoredOutcome = { winner: Side | null; title: string; detail: string } | null;

type Stored = {
    config: Config;
    startFen: string;
    moves: string[];
    clocks: { w: number; b: number };
    human: Side;
    flipped: boolean;
    outcome?: StoredOutcome;
    done: boolean;
    at: number;
};

const REVIEW_KEY = 'checkmate.review.v1';
const SETTINGS_KEY = 'checkmate.settings.v1';

const GRADE_MARK: Record<Grade, string> = {
    brilliant: '!!', great: '!', best: '★', excellent: '✓', good: '·', book: '',
    inaccuracy: '?!', mistake: '?', miss: '×', blunder: '??',
};
const GRADE_NAME: Record<Grade, string> = {
    brilliant: 'Brilliant', great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good',
    book: 'Book', inaccuracy: 'Inaccuracy', mistake: 'Mistake', miss: 'Miss', blunder: 'Blunder',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

let game: Game | null = null;
let stored: Stored | null = null;
let index = 0;
let flipped = false;
let board: Board | null = null;
let analysis: Analysis | null = null;

function load(): Stored | null
{
    try
    {
        const raw = localStorage.getItem(REVIEW_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Stored;
        if (!parsed || !Array.isArray(parsed.moves) || typeof parsed.startFen !== 'string') return null;
        return parsed;
    }
    catch
    {
        return null;
    }
}

function buildGame(data: Stored): Game | null
{
    let built: Game;
    try
    {
        built = createGame(data.config, data.startFen, data.human);
    }
    catch
    {
        return null;
    }
    for (const uci of data.moves)
    {
        const move = fromUci(currentPosition(built), uci);
        if (!move) return null;
        applyMove(built, move);
    }
    built.flipped = !!data.flipped;
    return built;
}

function readSettings(): { theme: ReturnType<typeof themeOf>; coordinates: boolean }
{
    try
    {
        const raw = localStorage.getItem(SETTINGS_KEY);
        const parsed = raw ? JSON.parse(raw) as { theme?: string; coordinates?: boolean } : {};
        return { theme: themeOf(parsed.theme ?? 'green'), coordinates: parsed.coordinates !== false };
    }
    catch
    {
        return { theme: themeOf('green'), coordinates: true };
    }
}

function viewAt(at: number): { pos: Position; ids: Array<number | null>; last: Game['plies'][number]['move'] | null }
{
    if (!game) throw new Error('no game');
    if (at < 0) return { pos: game.startPos, ids: game.startIds, last: null };
    const ply = game.plies[at];
    return { pos: ply.pos, ids: ply.ids, last: ply.move };
}

function kingSquare(pos: Position): number | null
{
    for (let sq = 0; sq < 64; sq++)
    {
        const piece = pos.board[sq];
        if (piece && piece.t === 'k' && piece.c === pos.turn) return sq;
    }
    return null;
}

function bestArrow(at: number): { from: number; to: number } | null
{
    if (!game) return null;
    const review = game.plies[at]?.review;
    if (!review?.bestUci) return null;
    const before = at === 0 ? game.startPos : game.plies[at - 1].pos;
    const move = fromUci(before, review.bestUci);
    return move ? { from: move.from, to: move.to } : null;
}

function drawBoard(): void
{
    if (!board || !game) return;
    const settings = readSettings();
    const view = viewAt(index);
    const check = inCheck(view.pos) ? kingSquare(view.pos) : null;
    board.draw({
        pos: view.pos,
        ids: view.ids,
        flipped,
        last: view.last,
        selected: null,
        targets: [],
        check,
        hint: null,
        arrow: bestArrow(index),
        premove: null,
        userArrow: null,
        theme: settings.theme,
        coordinates: settings.coordinates,
        interactive: false,
    });
    renderCounter();
    renderMoveList();
}

function sideLabel(side: Side): string
{
    if (!game || !stored) return side === 'w' ? 'White' : 'Black';
    if (side === stored.human) return 'You';
    if (stored.config.mode === 'bot') return `Computer · Level ${stored.config.level}`;
    return 'Opponent';
}

function renderSeats(): void
{
    if (!game || !stored) return;
    const topSide: Side = flipped ? stored.human : (stored.human === 'w' ? 'b' : 'w');
    const bottomSide: Side = flipped ? (stored.human === 'w' ? 'b' : 'w') : stored.human;
    $('rvTop').innerHTML = seat(topSide);
    $('rvBottom').innerHTML = seat(bottomSide);
}

function seat(side: Side): string
{
    return `<span class="rv__avatar">${side === 'w' ? '♔' : '♚'}</span>
        <span class="rv__name">${sideLabel(side)}</span>
        <span class="rv__side">${side === 'w' ? 'White' : 'Black'}</span>`;
}

function renderCounter(): void
{
    if (!game) return;
    const total = game.plies.length;
    const shown = index + 1;
    $('rvCounter').textContent = `${shown} / ${total}`;
}

function moveNumber(at: number): string
{
    return `${Math.floor(at / 2) + 1}${at % 2 === 0 ? '.' : '…'}`;
}

function renderMoveList(): void
{
    if (!game) return;
    const list = $('rvMoves');
    if (!game.plies.length)
    {
        list.innerHTML = '<li class="rv__emptymoves">No moves were played.</li>';
        return;
    }
    const rows: string[] = [];
    for (let i = 0; i < game.plies.length; i += 2)
    {
        const white = game.plies[i];
        const black = game.plies[i + 1];
        rows.push(`<li class="moverow">
            <span class="moverow__num">${i / 2 + 1}.</span>
            ${moveCell(white, i)}
            ${black ? moveCell(black, i + 1) : '<span class="san san--empty"></span>'}
        </li>`);
    }
    list.innerHTML = rows.join('');
    for (const button of list.querySelectorAll<HTMLButtonElement>('.san[data-ply]'))
    {
        button.addEventListener('click', () => { index = Number(button.dataset.ply); drawBoard(); });
    }
    const active = list.querySelector<HTMLElement>('.san--active');
    active?.scrollIntoView({ block: 'nearest' });
}

function moveCell(ply: Game['plies'][number], at: number): string
{
    const review = ply.review;
    const marked = review && review.grade !== 'good' ? review : null;
    const cls = marked ? ` san--${marked.grade}` : '';
    const mark = marked ? `<span class="san__mark">${GRADE_MARK[marked.grade]}</span>` : '';
    const title = review
        ? `${GRADE_NAME[review.grade]} · ${evalText(review.eval)} · ${Math.round(review.accuracy)}% accurate${review.best ? ` · best was ${review.best}` : ''}`
        : '';
    return `<button class="san${cls} ${index === at ? 'san--active' : ''}" data-ply="${at}"${title ? ` title="${title}"` : ''}>${ply.san}${mark}</button>`;
}

function evalText(cp: number): string
{
    if (Math.abs(cp) >= 90000) return cp > 0 ? 'Mate for White' : 'Mate for Black';
    const pawns = Math.max(-99, Math.min(99, cp / 100));
    return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(1)}`;
}

function renderResult(): void
{
    if (!stored) return;
    const outcome = stored.outcome;
    if (!outcome)
    {
        $('rvResult').textContent = stored.done ? 'Game over' : 'Unfinished game';
        return;
    }
    const humanWon = outcome.winner === stored.human;
    const humanLost = outcome.winner !== null && !humanWon;
    const verdict = humanWon ? 'You won' : humanLost ? 'You lost' : 'Draw';
    $('rvResult').textContent = `${verdict} · ${outcome.title}${outcome.detail ? ` · ${outcome.detail}` : ''}`;
    $('rvResult').classList.toggle('is-win', humanWon);
    $('rvResult').classList.toggle('is-loss', humanLost);
}

function renderAccuracy(): void
{
    const host = $('rvAccuracy');
    if (!analysis)
    {
        host.innerHTML = '<p class="rv__pending">Analysis runs in your browser. This can take a moment.</p>';
        return;
    }
    const side = (s: Side): string => {
        const percent = analysis!.accuracy[s];
        const count = analysis!.tally[s];
        const grades = (['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'] as Grade[])
            .filter(g => count[g] > 0)
            .map(g => `<span class="rv__pill rv__pill--${g}">${GRADE_NAME[g]} ${count[g]}</span>`)
            .join('');
        return `<div class="rv__accrow">
            <div class="rv__accside">
                <span>${sideLabel(s)}</span>
                <b>${percent}%</b>
            </div>
            <div class="rv__accbar"><i style="width:${percent}%"></i></div>
            <div class="rv__pills">${grades}</div>
        </div>`;
    };
    host.innerHTML = side('w') + side('b');
}

function renderMoments(): void
{
    const host = $('rvMoments');
    if (!analysis)
    {
        host.innerHTML = '';
        return;
    }
    const worst = analysis.worst.slice(0, 6);
    const highlights: typeof worst = [];
    if (game)
    {
        for (let at = 0; at < game.plies.length; at++)
        {
            const review = game.plies[at].review;
            if (review && (review.grade === 'brilliant' || review.grade === 'great'))
            {
                highlights.push({ ply: at, san: game.plies[at].san, side: game.plies[at].move.c, loss: 0, grade: review.grade, best: null });
            }
        }
    }
    if (!worst.length && !highlights.length)
    {
        host.innerHTML = '<p class="rv__pending">No serious mistakes. Clean game.</p>';
        return;
    }
    const row = (entry: typeof worst[number]): string => `
        <button class="rv__moment" data-ply="${entry.ply}">
            <span class="rv__momentmove">${moveNumber(entry.ply)} ${entry.san}</span>
            <span class="rv__momentgrade rv__pill--${entry.grade}">${GRADE_NAME[entry.grade]}</span>
            <span class="rv__momentbest">${entry.best ? `best was ${entry.best}` : ''}</span>
        </button>`;
    const best = highlights.slice(0, 4).map(row).join('');
    const bad = worst.map(row).join('');
    host.innerHTML = best + bad;
    for (const button of host.querySelectorAll<HTMLButtonElement>('[data-ply]'))
    {
        button.addEventListener('click', () => { index = Number(button.dataset.ply); drawBoard(); });
    }
}

async function runAnalysis(): Promise<void>
{
    if (!game) return;
    if (!game.plies.length)
    {
        renderAccuracy();
        renderMoments();
        return;
    }
    $('rvProgress').hidden = false;
    const bar = $('rvProgressBar');
    const text = $('rvProgressText');
    try
    {
        analysis = await analyzeGameData(game, (done, total) =>
        {
            bar.style.width = `${Math.round((done / Math.max(1, total)) * 100)}%`;
            text.textContent = `Move ${done} of ${total}`;
        });
    }
    catch
    {
        text.textContent = 'The engine could not finish. Showing the game without grades.';
    }
    $('rvProgress').hidden = true;
    renderAccuracy();
    renderMoments();
    renderMoveList();
}

function bind(): void
{
    $('rvFirst').textContent = '«';
    $('rvPrev').textContent = '‹';
    $('rvNext').textContent = '›';
    $('rvLast').textContent = '»';
    $('rvFirst').addEventListener('click', () => { index = -1; drawBoard(); });
    $('rvPrev').addEventListener('click', () => { index = Math.max(-1, index - 1); drawBoard(); });
    $('rvNext').addEventListener('click', () => { if (game) { index = Math.min(game.plies.length - 1, index + 1); drawBoard(); } });
    $('rvLast').addEventListener('click', () => { if (game) { index = game.plies.length - 1; drawBoard(); } });
    $('rvFlip').addEventListener('click', () => { flipped = !flipped; renderSeats(); drawBoard(); });

    window.addEventListener('keydown', event =>
    {
        if (!game) return;
        if (event.key === 'ArrowLeft') { index = Math.max(-1, index - 1); drawBoard(); event.preventDefault(); }
        if (event.key === 'ArrowRight') { index = Math.min(game.plies.length - 1, index + 1); drawBoard(); event.preventDefault(); }
    });
}

function start(): void
{
    stored = load();
    if (!stored)
    {
        $('rvEmpty').hidden = false;
        return;
    }
    game = buildGame(stored);
    if (!game)
    {
        $('rvEmpty').hidden = false;
        return;
    }

    const settings = readSettings();
    applyTheme(settings.theme);
    $('brandMark').innerHTML = pieceSvg('wn');

    index = game.plies.length - 1;
    flipped = game.flipped;
    board = new Board({
        canPick: () => false,
        onTap: () => { /* a review board does not move */ },
        onDrop: () => { /* a review board does not move */ },
        onArrow: () => { /* no drawing on a review board */ },
    });
    $('rvBoard').append(board.el);

    $('reviewRoot').hidden = false;
    renderSeats();
    renderResult();
    bind();
    drawBoard();
    renderAccuracy();
    renderMoments();
    void runAnalysis();
}

start();
