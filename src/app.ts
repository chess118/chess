/**
 * The game's screens and everything the player touches.
 *
 * One state object, one render pass: every handler changes something in `state` and then calls
 * `render()`. That keeps selection, review, the bot's turn and the clock from ever disagreeing.
 */
import {
    type Clocks,
    type Config,
    type Game,
    type Grade,
    type Ply,
    type Settings,
    type Side,
    agreeDraw,
    applyMove,
    canUndo,
    clearSavedGame,
    createGame,
    currentIds,
    currentPosition,
    findPremove,
    flag,
    isHumanTurn,
    lastMove,
    loadConfig,
    loadSettings,
    loadStats,
    recordResult,
    resign,
    restoreGame,
    saveConfig,
    saveGame,
    saveSettings,
    savedGame,
    toPgn,
    turn,
    undo,
} from './game.js';
import {
    type Move,
    type PieceType,
    type Position,
    clonePosition,
    fromUci,
    hasLegalMove,
    inCheck,
    legalMoves,
    legalMovesFrom,
    makeMove,
    other,
    positionFromFen,
    START_FEN,
    toFen,
    toSan,
    toUci,
} from './rules.js';
import { chooseMove, hintMove, type BotLevel } from './bot.js';
import { engineMove, warmEngine } from './engine.js';
import { openingName } from './openings.js';
import {
    answerChallenge,
    enterOnline,
    findProfile,
    joinLobby,
    pendingIncoming,
    profileById,
    restoreSession,
    sendChallenge,
    setPassword,
    signOut,
    watchChallenges,
    type Challenge,
    type OnlinePlayer,
    type Profile,
} from './cloud.js';
import { createRng } from './rng.js';
import { makeCode, host, guest, type Connection, type NetMessage } from './net.js';
import { LEVELS, THEMES, TIME_CONTROLS, applyTheme, themeOf } from './themes.js';
import { Board } from './board.js';
import { PIECE_SETS, pieceSvg } from './piece-art.js';
import { icon, type IconName } from './icons.js';
import { play, setSound, unlockAudio, type SfxName } from './sound.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
{
    const el = document.getElementById(id);
    if (!el) throw new Error(`missing #${id}`);
    return el as T;
};

type Screen = 'home' | 'game';

const state = {
    screen: 'home' as Screen,
    settings: loadSettings(),
    config: loadConfig(),
    game: createGame(loadConfig()),
    selected: null as number | null,
    targets: [] as Move[],
    /** a ply index while reviewing, null while the game is live */
    review: null as number | null,
    thinking: false,
    dialogOpen: false,
    botToken: 0,
    resultShown: false,
    recorded: false,
    evalCp: 0,
    lastSearch: null as { depth: number; nodes: number; score: number; ms: number } | null,
    arrow: null as { from: number; to: number } | null,
    /** a move queued for when the opponent has moved */
    premove: null as { from: number; to: number; san: string } | null,
    /** an arrow the player drew on the board */
    userArrow: null as { from: number; to: number } | null,
    /** Supabase account, online players and the request being shown */
    cloud: {
        profile: null as Profile | null,
        players: [] as OnlinePlayer[],
        incoming: [] as Challenge[],
        outgoing: null as Challenge | null,
        outgoingName: '',
        stopChallenges: null as (() => void) | null,
        stopLobby: null as (() => void) | null,
        loaded: false,
    },
    /** online-play state */
    online: {
        role: null as 'host' | 'guest' | null,
        code: null as string | null,
        connection: null as Connection | null,
        handle: null as { peer: any; cancel: () => void } | null,
        disconnected: false,
        waiting: false,
        opponentName: '' as string,
        chat: [] as Array<{ from: 'me' | 'them'; text: string }>,
    },
};

/* ------------------------------------------------------------------ worker */

type BotReply = { uci: string | null; depth?: number; nodes?: number; score?: number; ms?: number };

let worker: Worker | null = null;
let workerBroken = false;
let workerSeq = 0;
const pending = new Map<number, (reply: BotReply) => void>();

function ensureWorker(): Worker | null
{
    if (worker || workerBroken) return worker;
    try
    {
        worker = new Worker(new URL('./bot-worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent<{ id: number; uci: string | null; depth?: number; nodes?: number; score?: number; ms?: number }>): void =>
        {
            const resolve = pending.get(event.data.id);
            if (!resolve) return;
            pending.delete(event.data.id);
            resolve({ uci: event.data.uci ?? null, depth: event.data.depth, nodes: event.data.nodes, score: event.data.score, ms: event.data.ms });
        };
        worker.onerror = (): void =>
        {
            workerBroken = true;
            worker = null;
            for (const resolve of pending.values()) resolve({ uci: null });
            pending.clear();
        };
    }
    catch
    {
        workerBroken = true;
        worker = null;
    }
    return worker;
}

/** Ask the bot for a move (or a hint) without blocking the board. */
function askBot(kind: 'move' | 'hint', fen: string, level: BotLevel = 1): Promise<BotReply>
{
    // The lowest bots should miss things a beginner misses, even against a strong engine.
    const blunder = kind === 'move' ? (level === 1 ? 0.45 : level === 2 ? 0.18 : level === 3 ? 0.06 : 0) : 0;
    if (blunder && Math.random() < blunder)
    {
        try
        {
            const legal = legalMoves(positionFromFen(fen));
            if (legal.length)
            {
                const move = legal[Math.floor(Math.random() * legal.length)];
                return Promise.resolve({ uci: toUci(move), depth: 0, nodes: 0, score: 0, ms: 0 });
            }
        }
        catch { /* fall through to the engine */ }
    }

    return engineMove(fen, level, kind)
        .then(reply => reply
            ? { uci: reply.uci, depth: reply.depth, nodes: reply.nodes, score: reply.score, ms: reply.ms }
            : askBuiltIn(kind, fen, level))
        .catch(() => askBuiltIn(kind, fen, level));
}

/** The hand-rolled engine, used when Stockfish cannot start. */
function askBuiltIn(kind: 'move' | 'hint', fen: string, level: BotLevel): Promise<BotReply>
{
    const w = ensureWorker();
    if (w)
    {
        return new Promise<BotReply>(resolve =>
        {
            const id = ++workerSeq;
            let settled = false;
            const settle = (reply: BotReply): void =>
            {
                if (settled) return;
                settled = true;
                window.clearTimeout(guard);
                pending.delete(id);
                resolve(reply);
            };
            const guard = window.setTimeout(() =>
            {
                settle(searchInline(kind, fen, level));
            }, 12000);
            pending.set(id, reply => settle(reply));
            w.postMessage({ id, kind, fen, level, seed: (Math.random() * 1e9) | 0 });
        });
    }
    return Promise.resolve(searchInline(kind, fen, level));
}

/** The same search on this thread, for when a worker cannot start. */
function searchInline(kind: 'move' | 'hint', fen: string, level: BotLevel): BotReply
{
    const started = performance.now();
    try
    {
        const pos = positionFromFen(fen);
        if (kind === 'hint')
        {
            const move = hintMove(pos);
            return { uci: move ? toUci(move) : null, ms: performance.now() - started };
        }
        const choice = chooseMove(pos, level, createRng((Math.random() * 1e9) | 0));
        return { uci: choice ? toUci(choice.move) : null, depth: choice?.depth, nodes: choice?.nodes, score: choice?.score, ms: performance.now() - started };
    }
    catch
    {
        return { uci: null, ms: performance.now() - started };
    }
}

/* ------------------------------------------------------------------ board */

const board = new Board({
    canPick: sq =>
    {
        if (!interactive() && !canPremove()) return false;
        const piece = currentPosition(state.game).board[sq];
        if (!piece) return false;
        return piece.c === (interactive() ? turn(state.game) : state.game.human);
    },
    onTap: sq => onTap(sq),
    onDrop: (from, to) => onDrop(from, to),
    onArrow: (from, to) =>
    {
        state.userArrow = to === null ? null : { from, to };
        renderBoard();
    },
});

function interactive(): boolean
{
    return state.screen === 'game'
        && state.review === null
        && !state.game.outcome
        && !state.thinking
        && !state.dialogOpen
        && isHumanTurn(state.game);
}

/** While the opponent is on move, a bot/online game accepts a queued pre-move. */
function canPremove(): boolean
{
    const game = state.game;
    return state.screen === 'game'
        && state.review === null
        && !game.outcome
        && !state.dialogOpen
        && (game.config.mode === 'bot' || game.config.mode === 'online')
        && !isHumanTurn(game);
}

/* ------------------------------------------------------------------ helpers */

const sideName = (side: Side): string => (side === 'w' ? 'White' : 'Black');

const sideValue: Record<PieceType, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function formatClock(seconds: number): string
{
    const safe = Math.max(0, seconds);
    if (safe < 20)
    {
        const whole = Math.floor(safe);
        const tenth = Math.floor((safe - whole) * 10);
        return `0:${String(whole).padStart(2, '0')}.${tenth}`;
    }
    const total = Math.ceil(safe);
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function resultSentence(game: Game): string
{
    if (!game.outcome) return '';
    return game.outcome.detail || game.outcome.title;
}

function outcomeIsWin(game: Game): boolean
{
    return !!game.outcome?.winner && game.outcome.winner === game.human;
}

function outcomeIsLoss(game: Game): boolean
{
    return !!game.outcome?.winner && game.outcome.winner !== game.human;
}

function evaluateSound(move: Move, check: boolean): SfxName
{
    if (move.promo) return 'promote';
    if (move.castle) return 'castle';
    if (move.capture) return 'capture';
    if (check) return 'check';
    return 'move';
}

/* ------------------------------------------------------------------ render */

function applySettings(): void
{
    applyTheme(themeOf(state.settings.theme));
    setSound(state.settings.sound);
    document.documentElement.dataset.coords = state.settings.coordinates ? 'on' : 'off';
    document.documentElement.dataset.pieces = state.settings.pieces;
    const evalBar = document.getElementById('evalBar');
    if (evalBar) evalBar.hidden = !state.settings.coach && !state.settings.debug;
    const debug = document.getElementById('debugPanel');
    if (debug) debug.hidden = !state.settings.debug;
}

/** The four piece styles as small knight swatches. */
function pieceRowHtml(): string
{
    return PIECE_SETS.map(set => `
        <button class="piece-dot ${state.settings.pieces === set.id ? 'is-on' : ''}" data-piece="${set.id}" data-pieces="${set.id}"
            title="${set.name}" aria-label="${set.name} pieces">${pieceSvg('wn')}</button>`).join('');
}

function wirePieceRow(root: ParentNode): void
{
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-piece]'))
    {
        button.addEventListener('click', () =>
        {
            state.settings.pieces = button.dataset.piece as Settings['pieces'];
            saveSettings(state.settings);
            applySettings();
            play('click');
            for (const dot of document.querySelectorAll('.piece-dot'))
                dot.classList.toggle('is-on', dot.getAttribute('data-piece') === state.settings.pieces);
        });
    }
}

function showScreen(screen: Screen): void
{
    state.screen = screen;
    document.body.dataset.screen = screen;
    $('homeScreen').hidden = screen !== 'home';
    $('gameScreen').hidden = screen !== 'game';
    if (screen === 'home')
    {
        state.premove = null;
        state.userArrow = null;
        renderHome();
    }
    else render();
}

function render(): void
{
    const game = state.game;
    applySettings();

    $('modeLabel').textContent = game.config.mode === 'bot'
        ? `Computer · Level ${game.config.level}`
        : game.config.mode === 'online'
            ? `Online${state.online.opponentName ? ` · ${state.online.opponentName}` : ''}`
            : `Pass & play${game.config.opponent ? ` · vs ${game.config.opponent}` : ''}`;

    renderStatus();
    renderSeats();
    renderBoard();
    renderClocks();
    renderControls();
    renderEvalBar();
    renderReviewGraph();
    renderReviewHud();
    renderMoveList();
    renderChat();
    renderDebug();
}

function renderStatus(): void
{
    const game = state.game;
    const status = $('statusLine');
    let text: string;
    let tone = '';

    const opening = !game.outcome && state.review === null ? openingName(game) : null;
    if (state.review !== null)
    {
        text = `Reviewing · ${game.plies[state.review].san}`;
        tone = 'review';
    }
    else if (game.outcome)
    {
        text = game.outcome.winner === 'w' ? 'White wins' : game.outcome.winner === 'b' ? 'Black wins' : 'Draw';
        tone = 'over';
    }
    else if (state.premove)
    {
        text = `Pre-move · ${state.premove.san}`;
        tone = 'review';
    }
    else if (state.thinking) text = 'Thinking…';
    else if (game.config.mode === 'bot')
    {
        const checked = inCheck(currentPosition(game));
        text = isHumanTurn(game) ? (checked ? 'Your move · you are in check' : 'Your move') : 'Waiting for the bot';
    }
    else
    {
        const checked = inCheck(currentPosition(game));
        text = checked ? `Check · ${sideName(turn(game))} to move` : `${sideName(turn(game))} to move`;
    }

    if (opening && !state.thinking && !game.outcome) text = `${text} · ${opening}`;
    status.textContent = text;
    status.dataset.tone = tone;
}

function renderBoard(): void
{
    const game = state.game;
    const pos = state.review === null ? currentPosition(game) : game.plies[state.review].pos;
    const ids = state.review === null ? currentIds(game) : game.plies[state.review].ids;
    const last = state.review === null ? lastMove(game) : game.plies[state.review].move;
    const checked = inCheck(pos) ? pos.kings[pos.turn] : null;

    board.draw({
        pos,
        ids,
        flipped: game.flipped,
        last,
        selected: state.selected,
        targets: state.targets,
        check: checked,
        hint: game.hint,
        arrow: state.arrow,
        premove: state.premove ? { from: state.premove.from, to: state.premove.to } : null,
        userArrow: state.userArrow,
        theme: themeOf(state.settings.theme),
        coordinates: state.settings.coordinates,
        interactive: interactive() || canPremove(),
    });
}

function capturedFor(game: Game, side: Side): PieceType[]
{
    const pos = state.review === null ? currentPosition(game) : game.plies[state.review].pos;
    const lost: Record<Side, PieceType[]> = { w: [], b: [] };
    const start: Record<PieceType, number> = { p: 8, n: 2, b: 2, r: 2, q: 1, k: 1 };
    const live: Record<Side, Record<PieceType, number>> = {
        w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
        b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
    };
    for (const piece of pos.board) if (piece) live[piece.c][piece.t]++;
    for (const colour of ['w', 'b'] as Side[])
    {
        for (const type of ['q', 'r', 'b', 'n', 'p'] as PieceType[])
        {
            for (let i = 0; i < start[type] - live[colour][type]; i++) lost[colour].push(type);
        }
    }
    // The pieces this side has taken are the ones the other side lost.
    return lost[other(side)];
}

function materialLead(game: Game): number
{
    const pos = state.review === null ? currentPosition(game) : game.plies[state.review].pos;
    let score = 0;
    for (const piece of pos.board) if (piece) score += (piece.c === 'w' ? 1 : -1) * sideValue[piece.t];
    return score;
}

function seatName(game: Game, side: Side): { name: string; meta: string }
{
    if (game.config.mode === 'friend')
    {
        const name = side !== game.human && game.config.opponent ? game.config.opponent : sideName(side);
        return { name, meta: turn(game) === side ? 'To move' : 'Waiting' };
    }
    if (game.config.mode === 'online')
    {
        const mine = state.cloud.profile?.username || 'You';
        if (side === game.human) return { name: mine, meta: 'Playing ' + sideName(side) };
        return { name: state.online.opponentName || 'Opponent', meta: 'Playing ' + sideName(side) };
    }
    if (side === game.human) return { name: 'You', meta: 'Playing ' + sideName(side) };
    const level = LEVELS[game.config.level - 1];
    return { name: 'Stockfish', meta: `Level ${level.level} · ${level.rating} Elo` };
}

function displayClocks(game: Game): Clocks
{
    if (state.review !== null && game.plies[state.review]) return game.plies[state.review].clocks;
    return game.clocks;
}

function renderSeats(): void
{
    const game = state.game;
    const bottom: Side = game.flipped ? 'b' : 'w';
    const top = other(bottom);
    $('seatTop').innerHTML = seatHtml(top, game);
    $('seatBottom').innerHTML = seatHtml(bottom, game);
    clockCache.w = '';
    clockCache.b = '';
    renderClocks();
}

function seatHtml(side: Side, game: Game): string
{
    const { name, meta } = seatName(game, side);
    const taken = capturedFor(game, side);
    const lead = materialLead(game) * (side === 'w' ? 1 : -1);
    const active = !game.outcome && state.review === null && turn(game) === side;
    const thinking = state.thinking && game.config.mode === 'bot' && side !== game.human;
    const clocks = displayClocks(game);
    const takenHtml = taken
        .map(type => `<span class="taken__piece" title="${type}">${pieceSvg(other(side) + type)}</span>`)
        .join('');

    return `<div class="seat ${active ? 'seat--active' : ''}" data-side="${side}">
        <div class="seat__avatar">${game.config.mode === 'bot' && side !== game.human ? icon('robot', 22) : pieceSvg(side + 'n')}</div>
        <div class="seat__who">
            <div class="seat__line">
                <span class="seat__name">${name}</span>
                ${lead > 0 ? `<span class="seat__lead">+${lead}</span>` : ''}
            </div>
            <div class="seat__meta">${thinking ? '<span class="thinking">thinking<span>.</span><span>.</span><span>.</span></span>' : meta}</div>
            <div class="seat__taken">${takenHtml}</div>
        </div>
        ${game.config.minutes === 0 ? '' : `<div class="clock ${active ? 'clock--active' : ''}" data-clock="${side}">
            <span class="clock__time">${formatClock(clocks[side])}</span>
        </div>`}
    </div>`;
}

const clockCache: Record<Side, string> = { w: '', b: '' };

const GRADE_COLOR: Record<Grade, string> = {
    brilliant: '#5fd4c4', great: '#5aa9e6', best: '#81b64c', excellent: '#9bc95a', good: '#b9b9b9',
    book: '#a89a7a', inaccuracy: '#e3c568', mistake: '#e8944a', miss: '#e2685e', blunder: '#d64b4b',
};

/** A chess.com-style evaluation graph. Empty until the game has been reviewed. */
function evalGraphSvg(height: number, showCursor = false): string
{
    const game = state.game;
    const count = game.plies.length;
    if (!count || !game.plies.some(ply => ply.review)) return '';

    const width = 320;
    const padX = 8;
    const padY = 7;
    const mid = padY + (height - padY * 2) / 2;
    const x = (index: number): number => padX + (index / count) * (width - padX * 2);
    const y = (cp: number): number => padY + (1 - (Math.max(-1000, Math.min(1000, cp)) + 1000) / 2000) * (height - padY * 2);

    let line = `${x(0).toFixed(1)},${y(0).toFixed(1)}`;
    for (let i = 0; i < count; i++)
    {
        const review = game.plies[i].review;
        if (review) line += ` ${x(i + 1).toFixed(1)},${y(review.eval).toFixed(1)}`;
    }

    const dots: string[] = [];
    for (let i = 0; i < count; i++)
    {
        const review = game.plies[i].review;
        if (!review || (!BAD_GRADES.has(review.grade) && review.grade !== 'brilliant' && review.grade !== 'great')) continue;
        const cx = x(i + 1);
        const cy = y(review.eval);
        dots.push(`<rect x="${(cx - 2.5).toFixed(1)}" y="${(cy - 2.5).toFixed(1)}" width="5" height="5" rx="1.5" fill="${GRADE_COLOR[review.grade]}"><title>${GRADE_NAME[review.grade]} · move ${Math.floor(i / 2) + 1} · ${evalText(review.eval)}</title></rect>`);
    }

    const cursor = showCursor && state.review !== null
        ? `<line x1="${x(state.review + 1).toFixed(1)}" y1="${padY}" x2="${x(state.review + 1).toFixed(1)}" y2="${height - padY}" stroke="rgba(255,255,255,0.55)" stroke-width="1" vector-effect="non-scaling-stroke"/>`
        : '';

    const step = (width - padX * 2) / count;
    const hits = game.plies.map((_, i) =>
        `<rect class="evalgraph__hit" data-ply="${i}" x="${(x(i)).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${height}" fill="transparent"/>`).join('');

    return `<svg class="evalgraph__svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Evaluation graph">
        <line x1="0" y1="${mid.toFixed(1)}" x2="${width}" y2="${mid.toFixed(1)}" stroke="rgba(255,255,255,0.14)" stroke-width="1" vector-effect="non-scaling-stroke"/>
        <path d="M ${x(0).toFixed(1)},${mid.toFixed(1)} L ${line} L ${x(count).toFixed(1)},${mid.toFixed(1)} Z" fill="rgba(129,182,76,0.14)"/>
        <polyline points="${line}" fill="none" stroke="#81b64c" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
        ${cursor}
        ${dots.join('')}
        ${hits}
    </svg>`;
}

/** The small graph above the moves while a reviewed game is being stepped through. */
function renderReviewGraph(): void
{
    const host = document.getElementById('reviewGraph');
    if (!host) return;
    const svg = evalGraphSvg(64, true);
    host.hidden = !svg;
    host.innerHTML = svg;
    for (const hit of host.querySelectorAll<SVGElement>('[data-ply]'))
    {
        hit.addEventListener('click', () => setReview(Number(hit.dataset.ply)));
    }
}

/** A compact chess.com-style accuracy strip, visible once the game has been reviewed. */
function renderReviewHud(): void
{
    const host = document.getElementById('reviewHud');
    if (!host) return;
    const game = state.game;
    const reviewed = game.plies.some(ply => ply.review);
    if (!reviewed)
    {
        host.hidden = true;
        host.innerHTML = '';
        return;
    }

    const sum: Record<Side, number> = { w: 0, b: 0 };
    const count: Record<Side, number> = { w: 0, b: 0 };
    const bad: Record<Side, number> = { w: 0, b: 0 };
    for (const ply of game.plies)
    {
        if (!ply.review) continue;
        sum[ply.move.c] += ply.review.accuracy;
        count[ply.move.c] += 1;
        if (BAD_GRADES.has(ply.review.grade)) bad[ply.move.c] += 1;
    }
    const label = (side: Side): string =>
    {
        if (game.config.mode === 'friend') return sideName(side);
        return side === game.human ? 'You' : game.config.mode === 'bot' ? 'Bot' : 'Opponent';
    };
    const card = (side: Side): string =>
    {
        const value = count[side] ? Math.round(sum[side] / count[side]) : 0;
        return `<div class="accuracy accuracy--${side}">
            <span class="accuracy__who">${label(side)}</span>
            <span class="accuracy__value">${value}<small>%</small></span>
            <span class="accuracy__meta">${bad[side]} inaccurac${bad[side] === 1 ? 'y' : 'ies'} or worse</span>
        </div>`;
    };

    host.hidden = false;
    host.innerHTML = `${card('w')}${card('b')}`;
}

function renderEvalBar(): void
{
    const fill = document.getElementById('evalFill');
    const label = document.getElementById('evalLabel');
    if (!fill) return;
    const cp = Math.max(-800, Math.min(800, state.evalCp));
    const pct = 50 + (cp / 800) * 40;
    fill.style.height = `${pct}%`;
    if (label) label.textContent = `${cp >= 0 ? '+' : ''}${(cp / 100).toFixed(1)}`;
}

function renderDebug(): void
{
    const panel = document.getElementById('debugPanel');
    if (!panel) return;
    panel.hidden = !state.settings.debug;
    const ls = state.lastSearch;
    if (ls)
    {
        const d = document.getElementById('dbgDepth'); if (d) d.textContent = String(ls.depth);
        const n = document.getElementById('dbgNodes'); if (n) n.textContent = ls.nodes.toLocaleString();
        const s = document.getElementById('dbgScore'); if (s) s.textContent = (ls.score / 100).toFixed(2);
        const m = document.getElementById('dbgMs'); if (m) m.textContent = ls.ms.toFixed(0);
    }
}

function renderClocks(): void
{
    const game = state.game;
    const clocks = displayClocks(game);
    for (const side of ['w', 'b'] as Side[])
    {
        const el = document.querySelector<HTMLElement>(`.clock[data-clock="${side}"]`);
        if (!el) continue;
        const text = game.config.minutes === 0 ? '∞' : formatClock(clocks[side]);
        const low = game.config.minutes > 0 && clocks[side] <= 20;
        const critical = game.config.minutes > 0 && clocks[side] <= 10;
        const key = `${text}|${low}|${critical}|${game.config.minutes === 0}`;
        if (clockCache[side] === key) continue;
        clockCache[side] = key;
        const time = el.querySelector<HTMLElement>('.clock__time');
        if (time) time.textContent = text;
        el.classList.toggle('clock--low', low);
        el.classList.toggle('clock--critical', critical);
        el.classList.toggle('clock--off', game.config.minutes === 0);
    }
}

function renderControls(): void
{
    const game = state.game;
    const buttons = [
        { id: 'undoBtn', label: 'Undo', icon: 'undo', enabled: canUndo(game) && !state.thinking },
        { id: 'hintBtn', label: 'Hint', icon: 'bulb', enabled: interactive() },
        { id: 'drawBtn', label: 'Draw', icon: 'handshake', enabled: !game.outcome },
        { id: 'flipBtn', label: 'Flip', icon: 'flip', enabled: true },
        { id: 'resignBtn', label: 'Resign', icon: 'flag', enabled: !game.outcome },
    ] as const;

    for (const button of buttons)
    {
        const el = document.getElementById(button.id) as HTMLButtonElement | null;
        if (!el) continue;
        el.disabled = !button.enabled;
    }

    // Friends do not get hints: a hint turns a game between two people into a game against the app.
    const hint = document.getElementById('hintBtn');
    if (hint) hint.hidden = game.config.mode !== 'bot';

    // A draw can only be agreed with another person, so the button is online-only.
    const draw = document.getElementById('drawBtn');
    if (draw) draw.hidden = game.config.mode !== 'online';

    const review = $('reviewBar');
    if (state.review === null)
    {
        review.hidden = true;
    }
    else
    {
        review.hidden = false;
        const ply = game.plies[state.review];
        const grade = ply.review;
        const number = Math.floor(state.review / 2) + 1;
        const mark = grade ? ` · ${GRADE_MARK[grade.grade]} ${GRADE_NAME[grade.grade]}` : '';
        const evalLine = grade ? ` · ${evalText(grade.eval)}` : '';
        const best = grade?.best ? ` · best ${grade.best}` : '';
        const accuracy = grade ? ` · ${Math.round(grade.accuracy)}%` : '';
        $('reviewText').textContent = `${number}. ${ply.san}${mark}${evalLine}${best}${accuracy}`;
    }
}

const GRADE_MARK: Record<Grade, string> = {
    brilliant: '!!', great: '!', best: '★', excellent: '✓', good: '·', book: '',
    inaccuracy: '?!', mistake: '?', miss: '×', blunder: '??',
};
const GRADE_NAME: Record<Grade, string> = {
    brilliant: 'Brilliant', great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good',
    book: 'Book', inaccuracy: 'Inaccuracy', mistake: 'Mistake', miss: 'Miss', blunder: 'Blunder',
};
const BAD_GRADES: ReadonlySet<Grade> = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

/** "1.4" for a normal score, "Mate" once the engine is winning by force. */
function evalText(cp: number): string
{
    if (Math.abs(cp) >= 90000) return cp > 0 ? 'Mate for White' : 'Mate for Black';
    const pawns = Math.max(-99, Math.min(99, cp / 100));
    return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(1)}`;
}

function renderMoveList(): void
{
    const game = state.game;
    const list = $('moveList');
    const rows: string[] = [];
    const active = state.review;

    const cell = (ply: Ply, index: number): string =>
    {
        const review = ply.review;
        const marked = review && review.grade !== 'good' ? review : null;
        const cls = marked ? ` san--${marked.grade}` : '';
        const mark = marked ? `<span class="san__mark">${GRADE_MARK[marked.grade]}</span>` : '';
        const title = review
            ? `${GRADE_NAME[review.grade]} · ${evalText(review.eval)} · ${Math.round(review.accuracy)}% accurate${review.best ? ` · best was ${review.best}` : ''}`
            : '';
        return `<button class="san${cls} ${active === index ? 'san--active' : ''}" data-ply="${index}"${title ? ` title="${title}"` : ''}>${ply.san}${mark}</button>`;
    };

    for (let i = 0; i < game.plies.length; i += 2)
    {
        const white = game.plies[i];
        const black = game.plies[i + 1];
        rows.push(`<li class="moverow">
            <span class="moverow__num">${i / 2 + 1}.</span>
            ${cell(white, i)}
            ${black ? cell(black, i + 1) : '<span class="san san--empty"></span>'}
        </li>`);
    }

    list.innerHTML = rows.join('') || '<li class="moves__empty">The moves will appear here.</li>';
    if (active === null || active >= game.plies.length - 1) list.scrollTop = list.scrollHeight;

    for (const button of list.querySelectorAll<HTMLButtonElement>('.san[data-ply]'))
    {
        button.addEventListener('click', () =>
        {
            const ply = Number(button.dataset.ply);
            setReview(state.review === ply ? null : ply);
        });
    }

    const banner = $('resultBanner');
    if (game.outcome)
    {
        banner.hidden = false;
        banner.dataset.tone = outcomeIsWin(game) ? 'win' : outcomeIsLoss(game) ? 'loss' : 'draw';
        banner.innerHTML = `<span class="resultbanner__title">${game.outcome.title}</span>
            <span class="resultbanner__detail">${resultSentence(game)}</span>
            <button class="btn btn--primary btn--sm" id="rematchBanner">Rematch</button>`;
        $('rematchBanner').addEventListener('click', () => rematch());
    }
    else
    {
        banner.hidden = true;
        banner.innerHTML = '';
    }
}

function renderChat(): void
{
    const panel = document.getElementById('chatPanel');
    if (!panel) return;
    const online = state.game.config.mode === 'online';
    panel.hidden = !online;
    if (!online) return;

    const log = $('chatLog');
    log.replaceChildren(...state.online.chat.map(line =>
    {
        const el = document.createElement('p');
        el.className = `chat__line chat__line--${line.from}`;
        el.textContent = line.text;
        return el;
    }));
    log.scrollTop = log.scrollHeight;
}

function escapeText(text: string): string
{
    return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] ?? char));
}

function renderHome(): void
{
    applySettings();
    const config = state.config;
    // Home always plays the computer; online and pass-and-play are started elsewhere.
    if (config.mode !== 'bot')
    {
        config.mode = 'bot';
        saveConfig(config);
    }
    const level = LEVELS[config.level - 1];

    const levelValue = document.getElementById('levelValue');
    if (levelValue) levelValue.textContent = `Level ${level.level}`;
    const levelElo = document.getElementById('levelElo');
    if (levelElo) levelElo.textContent = `~${level.rating} Elo`;
    const slider = document.getElementById('levelSlider') as HTMLInputElement | null;
    if (slider) slider.value = String(config.level);

    for (const button of document.querySelectorAll<HTMLButtonElement>('#sideSeg [data-side]'))
    {
        button.classList.toggle('is-on', button.dataset.side === config.side);
    }

    const chips = document.getElementById('timeChips');
    if (chips)
    {
        chips.innerHTML = TIME_CONTROLS.map(time => `
            <button class="chip ${config.minutes === time.minutes ? 'is-on' : ''}" data-minutes="${time.minutes}">
                <span class="chip__label">${time.label}</span>
                <span class="chip__sub">${time.sub}</span>
            </button>`).join('');
        for (const button of chips.querySelectorAll<HTMLButtonElement>('[data-minutes]'))
        {
            button.addEventListener('click', () =>
            {
                state.config.minutes = Number(button.dataset.minutes);
                saveConfig(state.config);
                play('click');
                renderHome();
            });
        }
    }

    const themeRow = document.getElementById('themeRow');
    if (themeRow)
    {
        themeRow.innerHTML = THEMES.map(theme => `
            <button class="theme-dot ${state.settings.theme === theme.id ? 'is-on' : ''}" data-theme="${theme.id}"
                title="${theme.name}" aria-label="${theme.name} board">
                <span style="background:${theme.light}"></span><span style="background:${theme.dark}"></span>
            </button>`).join('');
        for (const button of themeRow.querySelectorAll<HTMLButtonElement>('[data-theme]'))
        {
            button.addEventListener('click', () =>
            {
                state.settings.theme = button.dataset.theme as Settings['theme'];
                saveSettings(state.settings);
                play('click');
                renderHome();
            });
        }
    }

    const sound = document.getElementById('soundToggle');
    if (sound)
    {
        sound.innerHTML = icon(state.settings.sound ? 'sound' : 'mute');
        sound.classList.toggle('is-off', !state.settings.sound);
    }

    const pieceRow = document.getElementById('pieceRow');
    if (pieceRow)
    {
        pieceRow.innerHTML = pieceRowHtml();
        wirePieceRow(pieceRow);
    }

    const saved = savedGame();
    const resumeCard = document.getElementById('resumeCard');
    const resumeText = document.getElementById('resumeText');
    if (resumeCard && resumeText)
    {
        resumeCard.hidden = !saved;
        if (saved)
        {
            const label = saved.config.mode === 'bot' ? `Computer · Level ${saved.config.level}` : 'Online';
            const moves = Math.ceil(saved.moves.length / 2);
            resumeText.textContent = `${label} · ${moves} move${moves === 1 ? '' : 's'}`;
        }
    }

    const stats = loadStats();
    const statsLine = document.getElementById('statsLine');
    if (statsLine)
    {
        statsLine.textContent = stats.games
            ? `${stats.games} game${stats.games === 1 ? '' : 's'} · ${stats.wins} won · ${stats.draws} drawn · ${stats.losses} lost`
            : 'Stockfish 16 · pre-moves · arrows · full game review';
    }

    renderAccount();
    renderOnline();
    maybeShowChallenge();
}

/* ------------------------------------------------------------------ accounts */

function renderAccount(): void
{
    const host = document.getElementById('accountArea');
    if (!host) return;
    const me = state.cloud.profile;
    if (!me)
    {
        host.innerHTML = `<button class="btn btn--primary btn--sm" id="accountSignIn">Play online</button>
            <button class="iconbtn iconbtn--sm" id="accountSettings" aria-label="Settings" title="Settings">${icon('menu', 18)}</button>`;
        host.querySelector('#accountSignIn')?.addEventListener('click', () => openAuth());
        host.querySelector('#accountSettings')?.addEventListener('click', () => openMenu());
        return;
    }
    host.innerHTML = `
        <span class="account__chip">
            <span class="account__avatar">${escapeText(me.username.slice(0, 1).toUpperCase())}</span>
            <span class="account__name">${escapeText(me.username)}</span>
            <span class="account__rating">${me.rating}</span>
        </span>
        <button class="iconbtn iconbtn--sm" id="accountSettings" aria-label="Settings" title="Settings">${icon('menu', 18)}</button>
        <button class="btn btn--ghost btn--sm" id="accountSignOut">Sign out</button>`;
    host.querySelector('#accountSignOut')?.addEventListener('click', () => { void doSignOut(); });
    host.querySelector('#accountSettings')?.addEventListener('click', () => openMenu());
}

function renderOnline(): void
{
    const me = state.cloud.profile;
    const out = document.getElementById('onlineSignedOut');
    const inn = document.getElementById('onlineSignedIn');
    if (out) out.hidden = !!me;
    if (inn) inn.hidden = !me;
    if (!me) return;

    const chip = document.getElementById('profileChip');
    if (chip)
    {
        chip.innerHTML = `
            <span class="me__avatar">${escapeText(me.username.slice(0, 1).toUpperCase())}</span>
            <span class="me__name">${escapeText(me.username)}</span>
            <span class="me__rating">${me.rating}</span>`;
    }
    renderOnlinePlayers();
}

function renderOnlinePlayers(): void
{
    const host = document.getElementById('playersList');
    if (!host) return;
    const players = state.cloud.players;
    const count = document.getElementById('playersCount');
    if (count) count.textContent = players.length ? `${players.length} online` : '';
    if (!players.length)
    {
        host.innerHTML = '<p class="players__empty">No one else is online right now.</p>';
        return;
    }
    host.innerHTML = players.map(player => `
        <div class="player">
            <span class="player__avatar">${escapeText(player.username.slice(0, 1).toUpperCase())}</span>
            <span class="player__name">${escapeText(player.username)}</span>
            <span class="player__rating">${player.rating}</span>
            <button class="btn btn--primary btn--sm" data-challenge="${player.id}">Challenge</button>
        </div>`).join('');

    for (const button of host.querySelectorAll<HTMLButtonElement>('[data-challenge]'))
    {
        button.addEventListener('click', () =>
        {
            const player = players.find(entry => entry.id === button.dataset.challenge);
            if (player) void challengePlayer(player);
        });
    }
}

function openAuth(): void
{
    const dialog = openDialog(`
        ${dialogHeader('Play online', 'Pick a name — no password or email. Leave it empty to play as a guest.')}
        <div class="auth">
            <input class="input" id="authName" type="text" maxlength="16" placeholder="Your name" autocomplete="nickname" spellcheck="false">
            <input class="input" id="authPass" type="password" maxlength="64" placeholder="Password (optional)" autocomplete="current-password">
            <p class="auth__hint">A password is optional. Set one to use the same name on another device.</p>
            <p class="auth__error" id="authError"></p>
            <button class="btn btn--primary btn--block" id="authIn">Play</button>
            <button class="btn btn--ghost btn--block" data-close>Cancel</button>
        </div>`, { dimissible: true });

    const name = dialog.querySelector<HTMLInputElement>('#authName')!;
    const pass = dialog.querySelector<HTMLInputElement>('#authPass')!;
    const error = dialog.querySelector<HTMLElement>('#authError')!;
    const playBtn = dialog.querySelector<HTMLButtonElement>('#authIn')!;
    dialog.querySelector('[data-close]')?.addEventListener('click', () => closeDialog());

    const run = async (): Promise<void> =>
    {
        error.textContent = '';
        playBtn.disabled = true;
        const typed = name.value.trim() || `Guest${Math.floor(1000 + Math.random() * 9000)}`;
        const result = await enterOnline(typed, pass.value.trim() || undefined);
        playBtn.disabled = false;
        if (result.error || !result.profile)
        {
            error.textContent = result.error ?? 'Could not start online play.';
            return;
        }
        state.cloud.profile = result.profile;
        startCloud();
        closeDialog();
        renderHome();
        toast(`Playing as ${result.profile.username}`);
    };

    playBtn.addEventListener('click', () => { void run(); });
    name.addEventListener('keydown', event => { if (event.key === 'Enter') void run(); });
    pass.addEventListener('keydown', event => { if (event.key === 'Enter') void run(); });
    name.focus();
}

async function doSignOut(): Promise<void>
{
    state.cloud.stopChallenges?.();
    state.cloud.stopLobby?.();
    state.cloud.profile = null;
    state.cloud.players = [];
    state.cloud.incoming = [];
    state.cloud.outgoing = null;
    state.cloud.outgoingName = '';
    state.cloud.stopChallenges = null;
    state.cloud.stopLobby = null;
    try { await signOut(); } catch { /* already gone */ }
    renderHome();
    toast('Signed out');
}

async function initCloud(): Promise<void>
{
    try
    {
        const profile = await restoreSession();
        state.cloud.profile = profile;
        if (profile) startCloud();
    }
    catch
    {
        /* offline: the computer and link games still work */
    }
    state.cloud.loaded = true;
    renderHome();
}

function startCloud(): void
{
    const profile = state.cloud.profile;
    if (!profile) return;
    state.cloud.stopChallenges?.();
    state.cloud.stopLobby?.();
    state.cloud.stopChallenges = watchChallenges(onChallengeRow);
    state.cloud.stopLobby = joinLobby(profile, players =>
    {
        state.cloud.players = players.filter(player => player.id !== profile.id);
        renderOnlinePlayers();
    });
    void pendingIncoming().then(rows =>
    {
        for (const row of rows) enqueueChallenge(row);
        maybeShowChallenge();
    });
}

function enqueueChallenge(row: Challenge): void
{
    if (!state.cloud.incoming.some(entry => entry.id === row.id)) state.cloud.incoming.push(row);
}

function onChallengeRow(row: Challenge): void
{
    const me = state.cloud.profile;
    if (!me) return;

    if (row.opponent === me.id)
    {
        if (row.status === 'pending')
        {
            enqueueChallenge(row);
            maybeShowChallenge();
        }
        else if (row.status === 'cancelled')
        {
            state.cloud.incoming = state.cloud.incoming.filter(entry => entry.id !== row.id);
        }
        return;
    }

    if (row.challenger === me.id)
    {
        if (row.status === 'accepted' && row.room && !state.online.role)
        {
            const name = state.cloud.outgoingName;
            state.cloud.outgoing = null;
            state.cloud.outgoingName = '';
            startJoining(row.room, { opponent: name });
            toast(`${name || 'Opponent'} accepted — joining the game`);
        }
        else if (row.status === 'declined')
        {
            const name = state.cloud.outgoingName || 'Player';
            state.cloud.outgoing = null;
            state.cloud.outgoingName = '';
            toast(`${name} declined the challenge`);
        }
        else if (row.status === 'cancelled')
        {
            state.cloud.outgoing = null;
        }
    }
}

let showingChallenge = false;

function maybeShowChallenge(): void
{
    if (state.dialogOpen || state.screen !== 'home' || !state.cloud.incoming.length) return;
    void showChallenge(state.cloud.incoming[0]);
}

async function showChallenge(row: Challenge): Promise<void>
{
    if (showingChallenge) return;
    showingChallenge = true;
    const challenger = await profileById(row.challenger)
        ?? { id: row.challenger, username: 'A player', rating: 800 };
    showingChallenge = false;
    if (!state.cloud.incoming.some(entry => entry.id === row.id)) return;
    if (state.dialogOpen) return;

    const dialog = openDialog(`
        ${dialogHeader(`${challenger.username} challenged you`, `${row.minutes ? `${row.minutes} min` : 'No clock'} · ${row.challenger_side === 'w' ? 'They play White' : 'They play Black'}`)}
        <div class="dialog__actions">
            <button class="btn btn--primary btn--block" data-accept>Accept</button>
            <button class="btn btn--subtle btn--block" data-decline>Decline</button>
        </div>`, { dimissible: false });

    dialog.querySelector('[data-accept]')?.addEventListener('click', () => { void acceptChallenge(row, challenger); });
    dialog.querySelector('[data-decline]')?.addEventListener('click', () => { void declineChallenge(row); });
}

async function acceptChallenge(row: Challenge, challenger: Profile): Promise<void>
{
    const room = makeCode();
    const mySide: 'w' | 'b' = row.challenger_side === 'w' ? 'b' : 'w';
    state.cloud.incoming = state.cloud.incoming.filter(entry => entry.id !== row.id);
    closeDialog();
    startHosting(mySide, row.minutes, { code: room, opponent: challenger.username });
    const result = await answerChallenge(row.id, 'accepted', room);
    if (result.error)
    {
        cleanupOnline();
        closeDialog();
        toast(result.error);
        return;
    }
    toast('Challenge accepted — waiting for them to join');
}

async function declineChallenge(row: Challenge): Promise<void>
{
    state.cloud.incoming = state.cloud.incoming.filter(entry => entry.id !== row.id);
    closeDialog();
    await answerChallenge(row.id, 'declined');
    toast('Challenge declined');
    maybeShowChallenge();
}

async function challengePlayer(target: Profile | OnlinePlayer): Promise<void>
{
    const me = state.cloud.profile;
    if (!me) { openAuth(); return; }
    if (target.id === me.id) { toast('That is you.'); return; }

    const minutes = state.config.minutes || 10;
    const side: 'w' | 'b' = state.config.side === 'b'
        ? 'b'
        : state.config.side === 'random'
            ? (Math.random() < 0.5 ? 'w' : 'b')
            : 'w';
    const result = await sendChallenge({ id: target.id, username: target.username, rating: target.rating }, minutes, side);
    if (result.error) { toast(result.error); return; }
    state.cloud.outgoing = result.challenge ?? null;
    state.cloud.outgoingName = target.username;
    toast(`Challenge sent to ${target.username}`);
}

async function challengeByName(): Promise<void>
{
    const input = document.getElementById('challengeName') as HTMLInputElement | null;
    const name = input?.value.trim() ?? '';
    if (!name) { toast('Enter a username'); return; }
    if (!state.cloud.profile) { openAuth(); return; }
    const profile = await findProfile(name);
    if (!profile) { toast('No player with that username'); return; }
    if (profile.id === state.cloud.profile.id) { toast('That is you.'); return; }
    if (input) input.value = '';
    await challengePlayer(profile);
}

/** Keep a copy of the finished game for the separate review page. */
function stashReview(game: Game): void
{
    localStorage.setItem('checkmate.review.v1', JSON.stringify({
        config: game.config,
        startFen: game.startFen,
        moves: game.plies.map(ply => toUci(ply.move)),
        clocks: game.clocks,
        human: game.human,
        flipped: game.flipped,
        outcome: game.outcome,
        done: !!game.outcome,
        at: Date.now(),
    }));
}

function openReviewPage(game: Game): void
{
    try
    {
        stashReview(game);
    }
    catch
    {
        toast('Could not open the review page');
        return;
    }
    location.href = 'review.html';
}

/* ------------------------------------------------------------------ game flow */

function resetGameFlags(): void
{
    state.selected = null;
    state.targets = [];
    state.review = null;
    state.thinking = false;
    state.resultShown = false;
    state.recorded = false;
    state.arrow = null;
    state.userArrow = null;
    state.premove = null;
    state.botToken++;
}

let onlinePingTimer: number | null = null;
let onlineWatchdog: number | null = null;

function clearOnlineTimers(): void
{
    if (onlinePingTimer !== null) { window.clearInterval(onlinePingTimer); onlinePingTimer = null; }
    if (onlineWatchdog !== null) { window.clearTimeout(onlineWatchdog); onlineWatchdog = null; }
}

function resetOnlineWatchdog(): void
{
    if (onlineWatchdog !== null) window.clearTimeout(onlineWatchdog);
    onlineWatchdog = window.setTimeout(() => markDisconnected(), 12000);
}

function cleanupOnline(): void
{
    clearOnlineTimers();
    try { state.online.connection?.close(); } catch { /* ignore */ }
    try { state.online.handle?.cancel(); } catch { /* ignore */ }
    state.online.role = null;
    state.online.code = null;
    state.online.connection = null;
    state.online.handle = null;
    state.online.disconnected = false;
    state.online.waiting = false;
    state.online.chat = [];
}

function startGame(config: Config): void
{
    // The friend's name belongs to this game, not to the home screen's saved defaults.
    state.config = { ...config, opponent: undefined };
    saveConfig(state.config);
    state.game = createGame(config);
    resetGameFlags();
    closeDialog();
    showScreen('game');
    maybeBotMove();
    if ((state.settings.coach || state.settings.debug) && state.game.config.mode !== 'online')
    {
        void computeArrow(state.game);
    }
}

function rematch(): void
{
    closeDialog();
    if (state.game.config.mode === 'online') { onlineRematch(); return; }
    startGame(state.game.config);
}

function startOnlineGame(humanSide: 'w' | 'b', minutes: number): void
{
    const config: Config = { mode: 'online', level: 2, side: humanSide, minutes, autoFlip: false };
    state.config = { ...config };
    state.game = createGame(config, START_FEN, humanSide);
    state.game.flipped = humanSide === 'b';
    resetGameFlags();
    state.online.chat = [];
    clearOnlineTimers();
    resetOnlineWatchdog();
    onlinePingTimer = window.setInterval(() =>
    {
        const conn = state.online.connection;
        if (conn && !state.online.disconnected) conn.send({ t: 'ping' });
    }, 4000);
    closeDialog();
    showScreen('game');
    render();
}

function handleNetMessage(message: NetMessage): void
{
    resetOnlineWatchdog();
    if (message.t === 'ping') return;
    if (message.t === 'hello')
    {
        const hostSide = message.hostSide;
        const humanSide: 'w' | 'b' = hostSide === 'w' ? 'b' : 'w';
        startOnlineGame(humanSide, message.minutes);
        return;
    }

    const game = state.game;
    if (!game || game.config.mode !== 'online') return;

    if (message.t === 'move')
    {
        if (game.outcome) return;
        const move = fromUci(currentPosition(game), message.uci);
        if (!move) return;
        // sync mover's clock
        const mover: 'w' | 'b' = move.c;
        game.clocks[mover] = message.clocks[mover];
        commitMove(move, true, true);
        return;
    }

    if (message.t === 'resign')
    {
        if (game.outcome) return;
        const loser: 'w' | 'b' = other(game.human) as 'w' | 'b';
        resign(game, loser);
        render();
        finish();
        return;
    }

    if (message.t === 'flag')
    {
        if (game.outcome) return;
        flag(game, message.loser);
        render();
        finish();
        return;
    }

    if (message.t === 'rematch')
    {
        onlineDoRematch();
        return;
    }

    if (message.t === 'draw-offer')
    {
        if (game.outcome) return;
        const dialog = openDialog(`
            ${dialogHeader('Draw offered', 'Your opponent offers a draw.')}
            <div class="dialog__actions">
                <button class="btn btn--primary btn--block" data-accept>Accept draw</button>
                <button class="btn btn--subtle btn--block" data-decline>Keep playing</button>
            </div>`, { dimissible: true });
        dialog.querySelector('[data-accept]')?.addEventListener('click', () =>
        {
            closeDialog();
            const conn = state.online.connection;
            if (conn) conn.send({ t: 'draw-accept' });
            if (state.game !== game || game.outcome) return;
            agreeDraw(game);
            render();
            finish();
        });
        dialog.querySelector('[data-decline]')?.addEventListener('click', () =>
        {
            closeDialog();
            const conn = state.online.connection;
            if (conn) conn.send({ t: 'draw-decline' });
        });
        return;
    }

    if (message.t === 'draw-accept')
    {
        if (game.outcome) return;
        agreeDraw(game);
        render();
        finish();
        return;
    }

    if (message.t === 'draw-decline')
    {
        toast('Draw offer declined');
        return;
    }

    if (message.t === 'chat')
    {
        const text = message.text.slice(0, 240).trim();
        if (!text) return;
        state.online.chat.push({ from: 'them', text });
        renderChat();
        toast(`Opponent: ${text.length > 48 ? `${text.slice(0, 47)}…` : text}`);
        return;
    }

    if (message.t === 'bye')
    {
        opponentLeft();
        return;
    }
}

/** The other player left: online chess gives the remaining player the win. */
function opponentLeft(): void
{
    const game = state.game;
    if (!game || game.config.mode !== 'online' || game.outcome) return;
    const loser: 'w' | 'b' = other(game.human) as 'w' | 'b';
    resign(game, loser);
    render();
    finish();
}

function handleNetClose(): void { markDisconnected(); }

function markDisconnected(): void
{
    clearOnlineTimers();
    if (state.online.role && state.game?.config.mode === 'online' && !state.online.disconnected)
    {
        state.online.disconnected = true;
        toast('Opponent disconnected');
        opponentLeft();
    }
}

function handleNetError(error: string): void
{
    /* ignore */
    if (error.toLowerCase().includes('unavailable') || error.toLowerCase().includes('taken'))
    {
        toast('That code is not available. Try again.');
        cleanupOnline();
        showScreen('home');
        return;
    }
    // connection dropped
    if (state.online.connection)
    {
        markDisconnected();
    }
}

function onlineRematch(): void
{
    const conn = state.online.connection;
    if (conn) conn.send({ t: 'rematch' });
    onlineDoRematch();
}

function onlineDoRematch(): void
{
    const game = state.game;
    const minutes = game.config.minutes;
    const humanSide: 'w' | 'b' = game.human === 'w' ? 'b' : 'w';
    const config: Config = { mode: 'online', level: 2, side: humanSide, minutes, autoFlip: false };
    state.config = { ...config };
    state.game = createGame(config, START_FEN, humanSide);
    state.game.flipped = humanSide === 'b';
    state.online.chat = [];
    resetGameFlags();
    closeDialog();
    showScreen('game');
    render();
}

function sendOnlineMove(move: Move): void
{
    const conn = state.online.connection;
    if (!conn) return;
    const game = state.game;
    conn.send({ t: 'move', uci: toUci(move), clocks: { ...game.clocks } });
}

function openCreateGame(): void
{
    const config = state.config;
    const dialog = openDialog(`
        ${dialogHeader('Create a game', 'Choose a time control, then share the code with a friend.')}
        <div class="online__create">
            <div class="field">
                <span class="label">Time</span>
                <div class="chips" id="onlineTimeChips"></div>
            </div>
            <div class="field">
                <span class="label">You play</span>
                <div class="seg seg--sm" id="onlineSideSeg" role="tablist">
                    <button class="seg__item" data-side="w" role="tab">White</button>
                    <button class="seg__item" data-side="b" role="tab">Black</button>
                    <button class="seg__item" data-side="random" role="tab">Random</button>
                </div>
            </div>
            <button class="btn btn--primary btn--block btn--lg" id="createConfirm">Create</button>
        </div>`, { dimissible: true });

    const timeHost = dialog.querySelector<HTMLElement>('#onlineTimeChips')!;
    const controls = [0, 1, 3, 5, 10, 15];
    const labels: Record<number, string> = { 0: 'No clock', 1: '1 min', 3: '3 min', 5: '5 min', 10: '10 min', 15: '15 min' };
    timeHost.innerHTML = controls.map(m => `<button class="chip ${config.minutes === m ? 'is-on' : ''}" data-minutes="${m}"><span class="chip__label">${labels[m]}</span></button>`).join('');
    for (const button of timeHost.querySelectorAll<HTMLButtonElement>('[data-minutes]'))
    {
        button.addEventListener('click', () =>
        {
            config.minutes = Number(button.dataset.minutes);
            for (const b of timeHost.querySelectorAll('.chip')) b.classList.toggle('is-on', b === button);
        });
    }
    const sideSeg = dialog.querySelector<HTMLElement>('#onlineSideSeg')!;
    let chosenSide: 'w' | 'b' | 'random' = config.side === 'b' || config.side === 'random' ? config.side : 'w';
    for (const button of sideSeg.querySelectorAll<HTMLButtonElement>('[data-side]'))
    {
        button.classList.toggle('is-on', button.dataset.side === chosenSide);
        button.addEventListener('click', () =>
        {
            chosenSide = button.dataset.side as 'w' | 'b' | 'random';
            for (const b of sideSeg.querySelectorAll('.seg__item')) b.classList.toggle('is-on', b === button);
        });
    }

    dialog.querySelector('#createConfirm')?.addEventListener('click', () =>
    {
        closeDialog();
        startHosting(chosenSide, config.minutes);
    });
}

function startHosting(
    sideChoice: 'w' | 'b' | 'random',
    minutes: number,
    options?: { code?: string; opponent?: string; quiet?: boolean },
): void
{
    cleanupOnline();
    const code = options?.code ?? makeCode();
    state.online.role = 'host';
    state.online.code = code;
    state.online.waiting = true;
    state.online.opponentName = options?.opponent ?? '';

    const side: 'w' | 'b' = sideChoice === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : sideChoice;

    const handle = host(code, {
        onOpen: (connection) =>
        {
            state.online.connection = connection;
            state.online.waiting = false;
            window.setTimeout(() =>
            {
                connection.send({ t: 'hello', minutes, hostSide: side });
                startOnlineGame(side, minutes);
                try { closeDialog(); } catch { /* ignore */ }
            }, 200);
        },
        onMessage: message => handleNetMessage(message),
        onClose: () => handleNetClose(),
        onError: error => handleNetError(error),
    });
    state.online.handle = handle;

    const link = `${location.origin}${location.pathname}?room=${code}`;
    const quiet = !!options?.quiet;
    const dialog = openDialog(`
        ${dialogHeader(
            quiet ? 'Waiting for your opponent' : 'Waiting for a friend',
            quiet ? 'The game starts as soon as they join.' : 'Share this code or link. The game starts when they join.',
        )}
        <div class="online__wait">
            ${quiet ? '' : `<div class="online__code">${code}</div>`}
            ${quiet ? '' : '<button class="btn btn--subtle btn--block" id="copyCodeBtn">Copy link</button>'}
            <button class="btn btn--ghost btn--block" id="cancelHostBtn">Cancel</button>
        </div>`, { dimissible: false });

    dialog.querySelector('#copyCodeBtn')?.addEventListener('click', () => copyText(link, 'Link copied'));
    dialog.querySelector('#cancelHostBtn')?.addEventListener('click', () =>
    {
        cleanupOnline();
        closeDialog();
        showScreen('home');
    });
}

function continueSaved(): void
{
    const saved = savedGame();
    if (!saved) return;
    const game = restoreGame(saved);
    if (!game)
    {
        clearSavedGame();
        renderHome();
        return;
    }
    state.config = { ...game.config };
    state.game = game;
    resetGameFlags();
    closeDialog();
    showScreen('game');
    maybeBotMove();
    if ((state.settings.coach || state.settings.debug) && state.game.config.mode !== 'online')
    {
        void computeArrow(state.game);
    }
}

function setReview(index: number | null): void
{
    state.review = index;
    state.selected = null;
    state.targets = [];
    state.arrow = null;
    state.userArrow = null;
    state.premove = null;

    if (index !== null)
    {
        const ply = state.game.plies[index];
        const review = ply?.review;
        state.evalCp = review ? review.eval : 0;

        // On a slip, draw the move that should have been played.
        if (review && BAD_GRADES.has(review.grade) && review.bestUci)
        {
            const before = index > 0 ? state.game.plies[index - 1].pos : state.game.startPos;
            const move = fromUci(before, review.bestUci);
            if (move) state.arrow = { from: move.from, to: move.to };
        }
    }

    render();
}

function selectSquare(sq: number): void
{
    state.selected = sq;
    state.targets = legalMovesFrom(currentPosition(state.game), sq);
    state.userArrow = null;
    render();
    renderBoard();
}

function deselect(): void
{
    state.selected = null;
    state.targets = [];
    renderBoard();
    renderControls();
}

/** The moves a pre-move could become, computed as if it were already this player's turn. */
function premoveOptions(from: number): Move[]
{
    const pos = clonePosition(currentPosition(state.game));
    pos.turn = state.game.human;
    return legalMovesFrom(pos, from);
}

/** A pre-move fires 0.1 s after the reply lands, so it costs 0.1 s on the clock. */
const PREMOVE_DELAY_MS = 100;

function queuePremove(move: Move): void
{
    const pos = clonePosition(currentPosition(state.game));
    pos.turn = state.game.human;
    state.premove = { from: move.from, to: move.to, san: toSan(pos, move) };
    state.selected = null;
    state.targets = [];
    play('click');
    render();
}

/** Play the queued pre-move if the opponent's reply left it legal. */
function playPremove(): void
{
    const pre = state.premove;
    if (!pre || state.game.outcome || state.screen !== 'game') return;
    const move = findPremove(state.game, pre.from, pre.to);
    state.premove = null;
    if (!move) { render(); return; }
    commitMove(move, false);
}

function onPremoveTap(sq: number): void
{
    const game = state.game;
    const queued = state.premove;
    // Tapping either end of a queued pre-move clears it.
    if (queued && state.selected === null && (sq === queued.from || sq === queued.to))
    {
        state.premove = null;
        play('click');
        render();
        return;
    }
    if (state.selected !== null)
    {
        const option = state.targets.find(move => move.to === sq);
        if (option) { queuePremove(option); return; }
        if (sq === state.selected) { deselect(); return; }
    }
    const piece = currentPosition(game).board[sq];
    if (piece && piece.c === game.human)
    {
        state.selected = sq;
        state.targets = premoveOptions(sq);
        state.userArrow = null;
        state.premove = null;
        renderBoard();
        return;
    }
    deselect();
}

function onTap(sq: number): void
{
    if (state.review !== null)
    {
        setReview(null);
        return;
    }
    if (!interactive())
    {
        if (canPremove()) onPremoveTap(sq);
        return;
    }

    const game = state.game;
    const pos = currentPosition(game);
    const piece = pos.board[sq];

    if (state.selected !== null)
    {
        const options = state.targets.filter(move => move.to === sq);
        if (options.length > 1)
        {
            const queen = state.settings.autoQueen ? options.find(move => move.promo === 'q') : null;
            if (queen) commitMove(queen, false);
            else openPromotion(options);
            return;
        }
        if (options.length === 1)
        {
            commitMove(options[0], false);
            return;
        }
        if (sq === state.selected)
        {
            deselect();
            return;
        }
        if (piece && piece.c === pos.turn)
        {
            selectSquare(sq);
            return;
        }
        play('illegal');
        board.bump(sq);
        return;
    }

    if (piece && piece.c === pos.turn) selectSquare(sq);
}

function onDrop(from: number, to: number): void
{
    if (state.review !== null) return;
    if (!interactive())
    {
        if (!canPremove()) return;
        state.selected = from;
        state.targets = premoveOptions(from);
        onPremoveTap(to);
        return;
    }
    if (state.selected !== from)
    {
        const pos = currentPosition(state.game);
        const piece = pos.board[from];
        if (!piece || piece.c !== pos.turn) return;
        selectSquare(from);
    }
    onTap(to);
}

/** Play a move: rules, sound, save, then whoever moves next. */
function commitMove(move: Move, byBot: boolean, remote = false): void
{
    const game = state.game;
    const before = currentPosition(game);
    const after = clonePosition(before);
    makeMove(after, move);
    const checked = inCheck(after);
    const mate = checked && !hasLegalMove(after);

    applyMove(game, move);
    state.selected = null;
    state.targets = [];
    state.review = null;
    state.arrow = null;
    state.userArrow = null;
    if (!byBot && !remote) state.premove = null;

    if (remote) play(evaluateSound(move, checked && !mate));
    else if (!byBot) play(evaluateSound(move, checked && !mate));
    else if (move.capture || move.promo) play(evaluateSound(move, false));

    render();
    // The move goes out even when it ends the game, or the other board never sees the mate.
    if (game.config.mode === 'online' && !byBot && !remote) sendOnlineMove(move);
    if (game.outcome) finish();
    else
    {
        if (game.config.mode !== 'online') saveGame(game);
        if ((!byBot || game.config.mode === 'friend') && game.config.mode !== 'online') maybeBotMove();
        if ((state.settings.coach || state.settings.debug) && game.config.mode !== 'online')
        {
            void computeArrow(game);
        }
    }

    if (!byBot && !remote && state.settings.coach && game.config.mode !== 'online')
    {
        void runCoach(before, move, game);
    }

    // Pre-moves run 0.1 s after the opponent's move is on the board.
    if ((byBot || remote) && !game.outcome) window.setTimeout(() => playPremove(), PREMOVE_DELAY_MS);
}

async function runCoach(before: Position, played: Move, game: Game): Promise<void>
{
    try
    {
        const level = Math.min(game.config.level, 3) as BotLevel;
        const rng = createRng(1);
        const bestChoice = chooseMove(before, level, rng);
        const bestUci = bestChoice ? toUci(bestChoice.move) : null;
        const bestScore = bestChoice ? bestChoice.score : 0;

        const after = clonePosition(before);
        makeMove(after, played);
        const oppChoice = chooseMove(after, level, createRng(2));
        const playedScore = oppChoice ? -oppChoice.score : 0;

        const diff = bestScore - playedScore;

        let label: string;
        if (bestUci && toUci(played) === bestUci) label = 'Best move';
        else if (diff <= 40) label = 'Good move';
        else if (diff <= 120) label = 'Inaccuracy';
        else if (diff <= 300) label = 'Mistake';
        else label = 'Blunder';

        let bestText = '';
        if (bestUci && toUci(played) !== bestUci)
        {
            const bestMove = fromUci(before, bestUci);
            if (bestMove) bestText = ` · best was ${toSan(before, bestMove)}`;
        }

        const evalText = `${playedScore >= 0 ? '+' : ''}${(playedScore / 100).toFixed(1)}`;
        toast(`${label}${bestText} (${evalText})`);

        state.evalCp = played.c === 'w' ? playedScore : -playedScore;
        renderEvalBar();
    }
    catch
    {
        /* ignore */
    }
}

async function computeArrow(game: Game): Promise<void>
{
    try
    {
        const level = Math.min(game.config.level, 3) as BotLevel;
        const reply = await askBot('move', toFen(currentPosition(game)), level);
        if (state.game !== game) return;
        if (reply.uci)
        {
            const move = fromUci(currentPosition(game), reply.uci);
            if (move)
            {
                state.arrow = { from: move.from, to: move.to };
                renderBoard();
            }
        }
    }
    catch { /* ignore */ }
}

function finish(): void
{
    const game = state.game;
    if (!game.outcome) return;
    try { stashReview(game); } catch { /* storage full: the result still shows */ }
    clearSavedGame();
    if (!state.recorded && game.config.mode === 'bot')
    {
        state.recorded = true;
        recordResult(game);
    }
    const isWin = outcomeIsWin(game);
    window.setTimeout(() =>
    {
        if (state.game !== game || game.outcome === null || state.resultShown) return;
        if (isWin) { play('win'); celebrate(); }
        else if (outcomeIsLoss(game)) play('lose');
        else play('draw');
        state.resultShown = true;
        openResult();
    }, 620);
}

function celebrate(): void
{
    const canvas = document.createElement('canvas');
    canvas.style.position = 'fixed';
    canvas.style.inset = '0';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '90';
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    document.body.append(canvas);
    const ctx = canvas.getContext('2d')!;
    const colors = ['#81B64C', '#F0D9B5', '#FFD700', '#FF6B6B', '#4ECDC4', '#A78BFA'];
    const pieces: Array<{ x: number; y: number; vx: number; vy: number; r: number; c: string; life: number }> = [];
    for (let i = 0; i < 120; i++)
    {
        pieces.push({
            x: canvas.width / 2,
            y: canvas.height / 3,
            vx: (Math.random() - 0.5) * 12,
            vy: Math.random() * -14 - 4,
            r: Math.random() * 6 + 3,
            c: colors[Math.floor(Math.random() * colors.length)],
            life: 1,
        });
    }
    let frame = 0;
    const tick = (): void =>
    {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        let alive = false;
        for (const p of pieces)
        {
            p.vy += 0.4;
            p.x += p.vx;
            p.y += p.vy;
            p.vx *= 0.99;
            p.life -= 0.012;
            if (p.life <= 0 || p.y > canvas.height) continue;
            alive = true;
            ctx.globalAlpha = Math.max(0, p.life);
            ctx.fillStyle = p.c;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        frame++;
        if (alive && frame < 240) requestAnimationFrame(tick);
        else canvas.remove();
    };
    requestAnimationFrame(tick);
}

function maybeBotMove(): void
{
    const game = state.game;
    if (game.config.mode !== 'bot' || game.outcome || isHumanTurn(game) || state.thinking) return;
    if (state.screen !== 'game') return;

    const token = ++state.botToken;
    state.thinking = true;
    renderStatus();
    renderSeats();
    renderControls();

    const fen = toFen(currentPosition(game));
    const level = game.config.level;
    const started = performance.now();

    void askBot('move', fen, level).then(reply =>
    {
        const uci = reply.uci;
        state.lastSearch = { depth: reply.depth ?? 0, nodes: reply.nodes ?? 0, score: reply.score ?? 0, ms: reply.ms ?? 0 };
        const elapsed = performance.now() - started;
        const base = 320 + Math.random() * 620 + state.game.config.level * 90;
        const wait = Math.max(260, base - elapsed);
        window.setTimeout(() =>
        {
            if (token !== state.botToken || state.screen !== 'game') return;
            state.thinking = false;
            if (!uci)
            {
                render();
                return;
            }
            const move = fromUci(currentPosition(state.game), uci);
            if (!move)
            {
                render();
                return;
            }
            commitMove(move, true);
        }, wait);
    });
}

/* ------------------------------------------------------------------ clock */

let lastFrame = performance.now();

function tick(now: number): void
{
    const delta = Math.min(0.5, (now - lastFrame) / 1000);
    lastFrame = now;
    const game = state.game;

    const running = state.screen === 'game'
        && !game.outcome
        && !state.dialogOpen
        && state.review === null
        && game.config.minutes > 0
        && game.plies.length > 0;

    if (running)
    {
        const side = turn(game);
        game.clocks[side] = Math.max(0, game.clocks[side] - delta);
        renderClocks();
        if (game.clocks[side] <= 0)
        {
            flag(game, side);
            render();
            finish();
            if (game.config.mode === 'online')
            {
                const conn = state.online.connection;
                if (conn) conn.send({ t: 'flag', loser: side });
            }
        }
    }
    requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ dialogs */

const overlay = $('overlay');

function openDialog(html: string, options: { dimissible?: boolean; onClose?: () => void; wide?: boolean } = {}): HTMLElement
{
    state.dialogOpen = true;
    overlay.innerHTML = `<div class="dialog${options.wide ? ' dialog--wide' : ''}" role="dialog" aria-modal="true" tabindex="-1">${html}</div>`;
    overlay.hidden = false;
    requestAnimationFrame(() =>
    {
        overlay.classList.add('is-open');
        const dialog = overlay.firstElementChild as HTMLElement | null;
        dialog?.focus({ preventScroll: true });
    });
    overlay.dataset.dismissible = options.dimissible === false ? 'no' : 'yes';
    overlay.onclick = event =>
    {
        if (event.target === overlay && overlay.dataset.dismissible === 'yes') closeDialog(options.onClose);
    };
    requestAnimationFrame(() => renderBoard());
    return overlay.firstElementChild as HTMLElement;
}

function closeDialog(onClose?: () => void): void
{
    const wasOpen = state.dialogOpen;
    state.dialogOpen = false;
    overlay.classList.remove('is-open');
    overlay.hidden = true;
    overlay.innerHTML = '';
    if (wasOpen && onClose) onClose();
    if (wasOpen) render();
}

function dialogHeader(title: string, subtitle = ''): string
{
    return `<div class="dialog__head">
        <h2 class="dialog__title">${title}</h2>
        ${subtitle ? `<p class="dialog__sub">${subtitle}</p>` : ''}
    </div>`;
}

function openPromotion(options: Move[]): void
{
    const colour = options[0].c;
    const order: PieceType[] = ['q', 'r', 'b', 'n'];
    const names: Record<string, string> = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };
    const dialog = openDialog(`
        ${dialogHeader('Promote to')}
        <div class="promo">
            ${order.map(type => `<button class="promo__choice" data-promo="${type}" aria-label="${names[type]}">
                ${pieceSvg(colour + type)}<span>${names[type]}</span>
            </button>`).join('')}
        </div>
        <button class="btn btn--subtle btn--block" data-cancel>Cancel</button>`, { dimissible: true });

    dialog.querySelector('[data-cancel]')?.addEventListener('click', () => closeDialog());
    for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-promo]'))
    {
        button.addEventListener('click', () =>
        {
            const move = options.find(option => option.promo === button.dataset.promo);
            closeDialog();
            if (move) commitMove(move, false);
        });
    }
}



function openResult(): void
{
    const game = state.game;
    if (!game.outcome) return;
    const win = outcomeIsWin(game);
    const loss = outcomeIsLoss(game);
    // Always read the result from the player's side, the way a chess site does.
    const headline = win ? 'You won' : loss ? 'You lost' : 'Draw';
    const who = game.outcome.winner
        ? `${sideName(game.outcome.winner)} wins`
        : 'Nobody wins';

    openDialog(`
        <div class="result result--${win ? 'win' : loss ? 'loss' : 'draw'}">
            <div class="result__icon">${icon(win ? 'trophy' : loss ? 'flag' : 'users', 30)}</div>
            <h2 class="result__title">${headline}</h2>
            <p class="result__reason">${who} · ${game.outcome.title} · ${resultSentence(game)}</p>
            <p class="result__line">${Math.ceil(game.plies.length / 2)} move${Math.ceil(game.plies.length / 2) === 1 ? '' : 's'} · ${game.config.minutes ? `${game.config.minutes} min per side` : 'no clock'}</p>
        </div>
        <div class="result__actions">
            <button class="btn btn--primary btn--block" data-analyze>${icon('sparkle', 16)} Game review</button>
            <button class="btn btn--subtle btn--block" data-rematch>Rematch</button>
            <button class="btn btn--subtle btn--block" data-review>Step through the game</button>
            <div class="result__row">
                <button class="btn btn--ghost" data-copy>${icon('copy', 16)} Copy PGN</button>
                <button class="btn btn--ghost" data-home>${icon('back', 16)} Home</button>
            </div>
        </div>`, { dimissible: true });

    overlay.querySelector('[data-rematch]')?.addEventListener('click', () => rematch());
    overlay.querySelector('[data-review]')?.addEventListener('click', () =>
    {
        closeDialog();
        if (game.plies.length) setReview(game.plies.length - 1);
    });
    overlay.querySelector('[data-analyze]')?.addEventListener('click', () =>
    {
        closeDialog();
        openReviewPage(game);
    });
    overlay.querySelector('[data-home]')?.addEventListener('click', () =>
    {
        closeDialog();
        clearSavedGame();
        showScreen('home');
    });
    overlay.querySelector('[data-copy]')?.addEventListener('click', () => copyText(toPgn(game), 'PGN copied'));
}

function copyText(text: string, message: string): void
{
    const done = (): void => toast(message);
    if (navigator.clipboard?.writeText)
    {
        void navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
        return;
    }
    fallbackCopy(text, done);
}

function fallbackCopy(text: string, done: () => void): void
{
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try { document.execCommand('copy'); } catch { /* nothing else to try */ }
    area.remove();
    done();
}

let toastTimer = 0;
function toast(message: string): void
{
    const el = $('toast');
    el.textContent = message;
    el.classList.add('is-on');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => el.classList.remove('is-on'), 1900);
}

function confirmDialog(title: string, body: string, confirmLabel: string, danger: boolean, onConfirm: () => void): void
{
    const dialog = openDialog(`
        ${dialogHeader(title, body)}
        <div class="dialog__actions">
            <button class="btn ${danger ? 'btn--danger' : 'btn--primary'} btn--block" data-yes>${confirmLabel}</button>
            <button class="btn btn--subtle btn--block" data-no>Keep playing</button>
        </div>`, { dimissible: true });

    dialog.querySelector('[data-yes]')?.addEventListener('click', () =>
    {
        closeDialog();
        onConfirm();
    });
    dialog.querySelector('[data-no]')?.addEventListener('click', () => closeDialog());
}

function openJoinGame(prefill?: string): void
{
    const dialog = openDialog(`
        ${dialogHeader('Join a game', 'Enter the code your friend shared.')}
        <div class="online__join">
            <input class="input" id="joinCodeInput" type="text" maxlength="8" placeholder="ABCDEF" autocomplete="off" spellcheck="false">
            <button class="btn btn--primary btn--block btn--lg" id="joinConfirm">Join</button>
            <button class="btn btn--ghost btn--block" id="joinCancel">Cancel</button>
        </div>`, { dimissible: true });

    const input = dialog.querySelector<HTMLInputElement>('#joinCodeInput')!;
    if (prefill) input.value = prefill;
    input.focus();
    input.addEventListener('input', () => { input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });

    dialog.querySelector('#joinConfirm')?.addEventListener('click', () =>
    {
        const code = input.value.trim();
        if (code.length < 4) { toast('Enter a valid code'); return; }
        closeDialog();
        startJoining(code);
    });
    dialog.querySelector('#joinCancel')?.addEventListener('click', () => closeDialog());
}

function startJoining(code: string, options?: { opponent?: string }): void
{
    cleanupOnline();
    state.online.role = 'guest';
    state.online.code = code;
    state.online.waiting = true;
    state.online.opponentName = options?.opponent ?? '';

    const handle = guest(code, {
        onOpen: (connection) =>
        {
            state.online.connection = connection;
            state.online.waiting = false;
        },
        onMessage: message => handleNetMessage(message),
        onClose: () => handleNetClose(),
        onError: error => handleNetError(error),
    });
    state.online.handle = handle;

    openDialog(`
        ${dialogHeader('Connecting…', 'Joining room ' + code.toUpperCase())}
        <div class="online__wait">
            <button class="btn btn--ghost btn--block" id="cancelJoinBtn">Cancel</button>
        </div>`, { dimissible: false });

    const dlg = document.querySelector('#overlay .dialog')!;
    dlg.querySelector('#cancelJoinBtn')?.addEventListener('click', () =>
    {
        cleanupOnline();
        closeDialog();
        showScreen('home');
    });
}

function openMenu(): void
{
    const settings = state.settings;
    const me = state.cloud.profile;
    const inGame = state.screen === 'game' && state.game.plies.length > 0;
    const dialog = openDialog(`
        ${dialogHeader('Settings')}
        <div class="menu">
            ${me ? `<div class="menu__row menu__row--stack">
                <span class="menu__label">Account · ${escapeText(me.username)}</span>
                <div class="menu__pass">
                    <input class="input" id="passInput" type="password" maxlength="64" placeholder="New password (optional)" autocomplete="new-password">
                    <button class="btn btn--subtle btn--sm" id="passSave">Save</button>
                </div>
                <span class="menu__note" id="passNote">A password lets this name work on another device.</span>
            </div>` : ''}
            <div class="menu__row">
                <span class="menu__label">Board</span>
                <div class="menu__themes">
                    ${THEMES.map(theme => `<button class="theme-dot ${settings.theme === theme.id ? 'is-on' : ''}" data-theme="${theme.id}"
                        title="${theme.name}" aria-label="${theme.name} board">
                        <span style="background:${theme.light}"></span><span style="background:${theme.dark}"></span>
                    </button>`).join('')}
                </div>
            </div>
            <div class="menu__row">
                <span class="menu__label">Pieces</span>
                <div class="pieces" id="menuPieces">${pieceRowHtml()}</div>
            </div>
            <label class="menu__row">
                <span class="menu__label">Sound</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-sound ${settings.sound ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <label class="menu__row">
                <span class="menu__label">Coordinates</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-coords ${settings.coordinates ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <label class="menu__row">
                <span class="menu__label">Queen without asking</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-autoqueen ${settings.autoQueen ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <label class="menu__row">
                <span class="menu__label">Ask before leaving a game</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-confirm ${settings.confirm ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <label class="menu__row">
                <span class="menu__label">Coach (move comments)</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-coach ${settings.coach ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <label class="menu__row">
                <span class="menu__label">Debug (engine stats)</span>
                <span class="switch switch--row">
                    <input type="checkbox" data-debug ${settings.debug ? 'checked' : ''}>
                    <span class="switch__track"><span class="switch__knob"></span></span>
                </span>
            </label>
            <div class="menu__row menu__row--stack">
                ${inGame ? `<button class="btn btn--subtle btn--block" data-copy-pgn>${icon('copy', 16)} Copy PGN</button>
                <button class="btn btn--subtle btn--block" data-copy-fen>${icon('copy', 16)} Copy position (FEN)</button>
                <button class="btn btn--subtle btn--block" data-review-game>${icon('sparkle', 16)} Game review</button>` : ''}
                <button class="btn btn--primary btn--block" data-new>${icon('sparkle', 16)} New game</button>
                <button class="btn btn--ghost btn--block" data-home>${icon('back', 16)} Back to home</button>
            </div>
            <p class="menu__hint">Keys: <b>U</b> undo · <b>H</b> hint · <b>F</b> flip · <b>←</b> <b>→</b> review · right-drag to draw an arrow</p>
        </div>`, { dimissible: true });

    for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-theme]'))
    {
        button.addEventListener('click', () =>
        {
            state.settings.theme = button.dataset.theme as Settings['theme'];
            saveSettings(state.settings);
            applySettings();
            render();
            for (const dot of dialog.querySelectorAll('.theme-dot')) dot.classList.toggle('is-on', dot === button);
        });
    }
    dialog.querySelector<HTMLInputElement>('[data-sound]')?.addEventListener('change', event =>
    {
        state.settings.sound = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
        setSound(state.settings.sound);
        play('click');
    });
    dialog.querySelector<HTMLInputElement>('[data-coords]')?.addEventListener('change', event =>
    {
        state.settings.coordinates = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
        render();
    });
    wirePieceRow(dialog);
    dialog.querySelector<HTMLInputElement>('[data-autoqueen]')?.addEventListener('change', event =>
    {
        state.settings.autoQueen = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
    });
    dialog.querySelector<HTMLInputElement>('[data-confirm]')?.addEventListener('change', event =>
    {
        state.settings.confirm = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
    });
    dialog.querySelector<HTMLInputElement>('[data-coach]')?.addEventListener('change', event =>
    {
        state.settings.coach = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
        applySettings();
        render();
    });
    dialog.querySelector<HTMLInputElement>('[data-debug]')?.addEventListener('change', event =>
    {
        state.settings.debug = (event.target as HTMLInputElement).checked;
        saveSettings(state.settings);
        applySettings();
        render();
    });
    dialog.querySelector('[data-copy-pgn]')?.addEventListener('click', () => copyText(toPgn(state.game), 'PGN copied'));
    dialog.querySelector('[data-copy-fen]')?.addEventListener('click', () =>
        copyText(toFen(currentPosition(state.game)), 'Position copied'));
    const passSave = dialog.querySelector<HTMLButtonElement>('#passSave');
    const passInput = dialog.querySelector<HTMLInputElement>('#passInput');
    const passNote = dialog.querySelector<HTMLElement>('#passNote');
    passSave?.addEventListener('click', async () =>
    {
        if (!passInput || !passNote) return;
        passSave.disabled = true;
        const result = await setPassword(passInput.value);
        passSave.disabled = false;
        passNote.textContent = result.error ?? 'Password saved. This name now works on any device.';
        if (!result.error) { passInput.value = ''; toast('Password saved'); }
    });
    dialog.querySelector('[data-review-game]')?.addEventListener('click', () =>
    {
        closeDialog();
        openReviewPage(state.game);
    });
    dialog.querySelector('[data-new]')?.addEventListener('click', () =>
    {
        closeDialog();
        resetGameFlags();
        showScreen('home');
    });
    dialog.querySelector('[data-home]')?.addEventListener('click', () =>
    {
        closeDialog();
        showScreen('home');
    });
}

/* ------------------------------------------------------------------ wiring */

function bindHome(): void
{
    for (const button of document.querySelectorAll<HTMLButtonElement>('#sideSeg [data-side]'))
    {
        button.addEventListener('click', () =>
        {
            const value = button.dataset.side;
            state.config.side = value === 'b' || value === 'random' ? value : 'w';
            saveConfig(state.config);
            play('click');
            renderHome();
        });
    }

    $('levelSlider')?.addEventListener('input', event =>
    {
        const level = Number((event.target as HTMLInputElement).value) as BotLevel;
        state.config.level = level;
        saveConfig(state.config);
        play('click');
        renderHome();
    });
    $('startBtn').addEventListener('click', () =>
    {
        unlockAudio();
        play('click');
        startGame(state.config);
    });
    $('resumeBtn').addEventListener('click', () =>
    {
        unlockAudio();
        play('click');
        continueSaved();
    });

    $('createGameBtn').addEventListener('click', () =>
    {
        unlockAudio();
        play('click');
        openCreateGame();
    });
    $('joinLinkBtn').addEventListener('click', () =>
    {
        unlockAudio();
        play('click');
        openJoinGame();
    });
    $('signInBtn').addEventListener('click', () => openAuth());
    $('challengeBtn').addEventListener('click', () => { void challengeByName(); });
    $('challengeName').addEventListener('keydown', event =>
    {
        if ((event as KeyboardEvent).key === 'Enter') void challengeByName();
    });
    $('soundToggle').addEventListener('click', () =>
    {
        state.settings.sound = !state.settings.sound;
        saveSettings(state.settings);
        setSound(state.settings.sound);
        unlockAudio();
        if (state.settings.sound) play('click');
        renderHome();
    });
}

function bindGame(): void
{
    $('backBtn').addEventListener('click', () =>
    {
        const game = state.game;
        if (game.config.mode === 'online')
        {
            const conn = state.online.connection;
            if (conn) conn.send({ t: 'bye' });
            cleanupOnline();
            showScreen('home');
            return;
        }
        if (!game.outcome && game.plies.length && state.settings.confirm)
        {
            confirmDialog('Leave this game?', 'It is saved, so you can pick it up again.', 'Save and leave', false, () =>
            {
                saveGame(game);
                showScreen('home');
            });
            return;
        }
        showScreen('home');
    });

    $('undoBtn').addEventListener('click', () =>
    {
        if (!canUndo(state.game)) return;
        state.botToken++;
        state.thinking = false;
        if (undo(state.game))
        {
            state.resultShown = false;
            state.recorded = false;
            state.review = null;
            state.premove = null;
            state.userArrow = null;
            state.arrow = null;
            saveGame(state.game);
            play('click');
            render();
        }
    });

    $('hintBtn').addEventListener('click', () =>
    {
        const game = state.game;
        if (!interactive() || game.config.mode !== 'bot') return;
        play('click');
        const fen = toFen(currentPosition(game));
        void askBot('hint', fen, game.config.level).then(reply =>
        {
            const uci = reply.uci;
            if (state.game !== game || !interactive() || !uci) return;
            const move = fromUci(currentPosition(game), uci);
            if (!move) return;
            game.hint = { from: move.from, to: move.to };
            renderBoard();
        });
    });

    $('flipBtn').addEventListener('click', () =>
    {
        state.game.flipped = !state.game.flipped;
        play('click');
        render();
    });

    $('drawBtn').addEventListener('click', () =>
    {
        const game = state.game;
        if (game.outcome || game.config.mode !== 'online') return;
        const conn = state.online.connection;
        if (!conn) return;
        conn.send({ t: 'draw-offer' });
        play('click');
        toast('Draw offer sent');
    });

    $('resignBtn').addEventListener('click', () =>
    {
        const game = state.game;
        if (game.outcome) return;
        // Online, the player at this keyboard resigns, even when it is the opponent's turn.
        const loser: Side = game.config.mode === 'friend' ? turn(game) : game.human;
        confirmDialog('Resign?', game.config.mode === 'bot'
            ? 'The bot takes the win.'
            : game.config.mode === 'online'
                ? 'You give up the game.'
                : `${sideName(loser)} gives up the game.`, 'Resign', true, () =>
        {
            if (game.config.mode === 'online')
            {
                const conn = state.online.connection;
                if (conn) conn.send({ t: 'resign' });
            }
            resign(game, loser);
            render();
            finish();
        });
    });

    $('menuBtn').addEventListener('click', openMenu);

    document.getElementById('chatForm')?.addEventListener('submit', event =>
    {
        event.preventDefault();
        const input = $('chatInput') as HTMLInputElement;
        const text = input.value.trim().slice(0, 240);
        if (!text || state.game.config.mode !== 'online') return;
        const conn = state.online.connection;
        if (!conn) return;
        conn.send({ t: 'chat', text });
        state.online.chat.push({ from: 'me', text });
        input.value = '';
        renderChat();
    });

    document.getElementById('analyzeBtn')?.addEventListener('click', () =>
    {
        const game = state.game;
        const fen = toFen(currentPosition(game));
        const level = game.config.level;
        void askBot('move', fen, level).then(reply =>
        {
            state.lastSearch = { depth: reply.depth ?? 0, nodes: reply.nodes ?? 0, score: reply.score ?? 0, ms: reply.ms ?? 0 };
            if (reply.uci)
            {
                const move = fromUci(currentPosition(game), reply.uci);
                if (move)
                {
                    const san = toSan(currentPosition(game), move);
                    toast(`Analysis: ${san} (${((reply.nodes ?? 0) / 1000).toFixed(1)}k nodes)`);
                }
            }
            renderDebug();
        });
    });

    $('gameReviewBtn').addEventListener('click', () =>
    {
        if (!state.game.plies.length) { toast('Play a move first'); return; }
        unlockAudio();
        play('click');
        openReviewPage(state.game);
    });

    $('reviewLive').addEventListener('click', () => setReview(null));
    $('reviewBack').addEventListener('click', () => setReview(Math.max(0, (state.review ?? state.game.plies.length) - 1)));
    $('reviewNext').addEventListener('click', () =>
    {
        const current = state.review ?? state.game.plies.length - 1;
        const next = current + 1;
        setReview(next >= state.game.plies.length - 1 ? null : next);
    });
}

function bindKeys(): void
{
    window.addEventListener('keydown', event =>
    {
        if (event.key === 'Escape')
        {
            if (state.dialogOpen) { closeDialog(); return; }
            if (state.review !== null) { setReview(null); return; }
            if (state.screen === 'game') $('backBtn').click();
            return;
        }
        if (state.dialogOpen) return;
        if (state.screen !== 'game') return;

        if (event.key === 'ArrowLeft')
        {
            const current = state.review ?? state.game.plies.length;
            if (current > 0) setReview(current - 1);
            event.preventDefault();
        }
        else if (event.key === 'ArrowRight')
        {
            const current = state.review ?? state.game.plies.length - 1;
            if (current + 1 >= state.game.plies.length - 1) setReview(null);
            else setReview(current + 1);
            event.preventDefault();
        }
        else if (event.key.toLowerCase() === 'u') $('undoBtn').click();
        else if (event.key.toLowerCase() === 'h') $('hintBtn').click();
        else if (event.key.toLowerCase() === 'f') $('flipBtn').click();
    });
}

function paintStaticIcons(): void
{
    $('backBtn').innerHTML = icon('back');
    $('menuBtn').innerHTML = icon('menu');
    $('reviewBack').innerHTML = icon('back', 18);
    $('reviewNext').innerHTML = icon('forward', 18);
    const controls: Array<[string, IconName]> = [
        ['undoBtn', 'undo'],
        ['hintBtn', 'bulb'],
        ['drawBtn', 'handshake'],
        ['flipBtn', 'flip'],
        ['resignBtn', 'flag'],
    ];
    for (const [id, name] of controls)
    {
        const el = document.getElementById(id);
        if (el) el.insertAdjacentHTML('afterbegin', icon(name, 19));
    }
}

function boot(): void
{
    paintStaticIcons();
    $('brandMark').innerHTML = pieceSvg('wn');
    $('boardHost').append(board.el);
    bindHome();
    bindGame();
    bindKeys();
    applySettings();
    const roomParam = new URLSearchParams(location.search).get('room');
    if (roomParam)
    {
        state.config.mode = 'online';
        saveConfig(state.config);
        // open join dialog after boot
        window.setTimeout(() => openJoinGame(roomParam), 50);
    }
    showScreen('home');
    void initCloud();
    warmEngine();
    requestAnimationFrame(tick);
    document.addEventListener('pointerdown', () => unlockAudio(), { once: true });
}

boot();

/* ------------------------------------------------------------------ testing hook */

declare global
{
    interface Window
    {
        checkmate?: {
            state: typeof state;
            game: () => Game;
            start: (config?: Partial<Config>) => void;
            fen: (fen: string) => void;
            move: (uci: string) => boolean;
            clocks: () => Clocks;
            screen: () => Screen;
        };
    }
}

window.checkmate = {
    state,
    game: () => state.game,
    start: (config?: Partial<Config>): void =>
    {
        startGame({ ...state.config, ...config });
    },
    fen: (fen: string): void =>
    {
        state.game = createGame({ ...state.config, mode: 'friend', minutes: 0 }, fen);
        resetGameFlags();
        showScreen('game');
    },
    move: (uci: string): boolean =>
    {
        const move = fromUci(currentPosition(state.game), uci);
        if (!move) return false;
        commitMove(move, false);
        return true;
    },
    clocks: () => ({ ...state.game.clocks }),
    screen: () => state.screen,
};
