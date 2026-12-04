/**
 * Stockfish 16, in its own worker, speaking UCI.
 *
 * The game ships the single-threaded WASM build in `vendor/`, so there is no CDN and no
 * SharedArrayBuffer requirement. One worker handles one search at a time; callers queue.
 * If the worker cannot start (a file:// page, an old browser) every call resolves null and the
 * app falls back to the hand-rolled engine in bot.ts.
 */

export type EngineResult = {
    uci: string | null;
    /** from the mover's side, in centipawns */
    score: number;
    depth: number;
    nodes: number;
    ms: number;
};

type Strength = {
    /** Stockfish's own Skill Level, 0-20 */
    skill: number;
    /** UCI_Elo, only used below the maximum */
    elo: number;
    /** search cap, so the lower levels really are beatable */
    depth: number;
    movetime: number;
};

const STRENGTH: Record<number, Strength> = {
    1: { skill: 0, elo: 1320, depth: 1, movetime: 90 },
    2: { skill: 1, elo: 1400, depth: 2, movetime: 130 },
    3: { skill: 4, elo: 1550, depth: 3, movetime: 180 },
    4: { skill: 7, elo: 1750, depth: 4, movetime: 250 },
    5: { skill: 10, elo: 2000, depth: 6, movetime: 350 },
    6: { skill: 13, elo: 2250, depth: 8, movetime: 450 },
    7: { skill: 17, elo: 2550, depth: 10, movetime: 600 },
    8: { skill: 20, elo: 3190, depth: 14, movetime: 900 },
};

const HINT: Strength = { skill: 20, elo: 3190, depth: 14, movetime: 600 };

let worker: Worker | null = null;
let broken = false;
let ready: Promise<boolean> | null = null;
let queue: Promise<unknown> = Promise.resolve();
const listeners = new Set<(line: string) => void>();

function dispatch(line: string): void
{
    for (const listener of [...listeners]) listener(line);
}

function spawn(): Worker | null
{
    if (worker || broken) return worker;
    try
    {
        worker = new Worker(new URL('../vendor/stockfish-nnue-16-single.js', import.meta.url));
        worker.onmessage = (event: MessageEvent<unknown>): void => dispatch(String(event.data));
        worker.onerror = (): void =>
        {
            broken = true;
            worker = null;
            dispatch('bestmove (none)');
        };
        worker.postMessage('uci');
    }
    catch
    {
        broken = true;
        worker = null;
    }
    return worker;
}

function waitFor(pattern: RegExp, timeoutMs: number): Promise<RegExpMatchArray | null>
{
    return new Promise(resolve =>
    {
        let done = false;
        const finish = (match: RegExpMatchArray | null): void =>
        {
            if (done) return;
            done = true;
            listeners.delete(listener);
            window.clearTimeout(timer);
            resolve(match);
        };
        const listener = (line: string): void =>
        {
            const match = line.match(pattern);
            if (match) finish(match);
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        listeners.add(listener);
    });
}

function start(): Promise<boolean>
{
    if (ready) return ready;
    ready = (async () =>
    {
        const w = spawn();
        if (!w) return false;
        // `uci` was already sent by spawn(); wait for its handshake, then quiet the engine.
        const uciok = await waitFor(/^uciok/, 10000);
        if (!uciok) return false;
        w.postMessage('setoption name Threads value 1');
        w.postMessage('setoption name Hash value 16');
        w.postMessage('isready');
        const readyok = await waitFor(/^readyok/, 10000);
        return !!readyok;
    })();
    return ready;
}

/** Load the engine before the first move; safe to call more than once. */
export function warmEngine(): void
{
    void start();
}

/** Play (or hint) with Stockfish. Null means "use the built-in engine instead". */
export function engineMove(fen: string, level: number, kind: 'move' | 'hint' = 'move'): Promise<EngineResult | null>
{
    const strength = kind === 'hint' ? HINT : STRENGTH[level] ?? STRENGTH[8];
    const limit = kind === 'move' && strength.elo < 3190;
    const started = performance.now();

    const run = async (): Promise<EngineResult | null> =>
    {
        const ok = await start();
        const w = worker;
        if (!ok || !w) return null;

        let score = 0;
        let depth = 0;
        let nodes = 0;
        const onLine = (line: string): void =>
        {
            if (!line.startsWith('info ')) return;
            const depthMatch = line.match(/\bdepth (\d+)/);
            if (depthMatch) depth = Number(depthMatch[1]);
            const nodesMatch = line.match(/\bnodes (\d+)/);
            if (nodesMatch) nodes = Number(nodesMatch[1]);
            const cp = line.match(/\bscore cp (-?\d+)/);
            if (cp) score = Number(cp[1]);
            const mate = line.match(/\bscore mate (-?\d+)/);
            if (mate) score = (Number(mate[1]) > 0 ? 1 : -1) * (100000 - Math.abs(Number(mate[1])) * 100);
        };
        listeners.add(onLine);

        w.postMessage(`setoption name Skill Level value ${strength.skill}`);
        w.postMessage(`setoption name UCI_LimitStrength value ${limit}`);
        if (limit) w.postMessage(`setoption name UCI_Elo value ${strength.elo}`);
        w.postMessage(`position fen ${fen}`);
        w.postMessage(`go depth ${strength.depth} movetime ${strength.movetime}`);

        const best = await waitFor(/^bestmove\s+(\S+)/, strength.movetime + 8000);
        listeners.delete(onLine);
        if (!best) { try { w.postMessage('stop'); } catch { /* worker gone */ } return null; }
        const uci = best[1] === '(none)' ? null : best[1];
        return { uci, score, depth, nodes, ms: performance.now() - started };
    };

    const task = queue.then(run, run);
    queue = task.catch(() => null);
    return task;
}
