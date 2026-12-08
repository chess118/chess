# Checkmate

A chess game for the browser: play a friend on this device, or take on a bot at eight
strengths. Plain TypeScript, HTML and CSS — no framework. The bots run on a bundled copy of
Stockfish 16 (WASM), and everything else the game draws is either CSS or inline SVG, so there
is nothing to download after the page.

## Play

The game is published at **https://reteshmani0-droid.github.io/checkmate/**.

To run it on this machine:

```
node serve.mjs
```

Then open <http://localhost:4180>. Any static server works; there is no build step for the
browser, because the compiled files in `js/` are committed.

To change the code, install TypeScript once and rebuild after each edit:

```
npx tsc -p .        # or: npm run build
```

`npm run serve` starts the same little server. There is nothing to install for either.

## What is in it

- **Three ways to play** — against the bot (levels 1–8, or play as White, Black or random),
  pass-and-play on this device with an optional board flip after every move, or **online**
  against a friend: create a game, share the six-letter code (or the link), and play
  peer-to-peer. No account, no server of ours.
- **Friends** — a local list of names on the home screen; start a pass-and-play game with one
  in a tap, or open the invite flow.
- **Pre-moves** — while the opponent thinks, move your piece anyway; it plays automatically if
  the opponent's reply leaves it legal, and is cancelled if not.
- **Full rules** — castling, en passant, promotion (with a picker), check, checkmate,
  stalemate, threefold repetition, the fifty-move rule, and draws for insufficient material.
- **Clocks** — bullet, blitz, rapid or no clock, with tenths under 20 seconds and a flag.
- **The board** — legal-move dots and capture rings, last-move and selected highlights, a
  pulsing check, a slide animation for every move, drag or tap to move, coordinates, and
  arrows you draw with a right-drag.
- **Controls** — undo (back to your own turn, past the bot's reply), a hint from the engine,
  flip, resign, and a move list you can click to review any position.
- **Around the game** — captured pieces and material lead, five board themes, synthesised
  sound, a PGN and FEN copy, saved games that survive a reload, and win/loss/draw stats.
- **Game review** — analyze any finished game: accuracy per side, an evaluation graph you
  can click, chess.com-style labels (brilliant, great, best, excellent, book, inaccuracy,
  mistake, miss, blunder), best-move arrows while reviewing, and key moments to jump to.
- **Keys** — `U` undo, `H` hint, `F` flip, `←` `→` review, `Esc` close or step back.

The bots are Stockfish 16, the single-threaded WASM build, kept in `vendor/` so it works
offline and without a CDN. It runs in its own Web Worker speaking UCI, so the board never
stutters while it thinks. Levels 1–8 map to Stockfish's Skill Level and a search cap, and the
lowest levels also play a random legal move some of the time, so they are genuinely beatable.
If the worker cannot start, the built-in negamax search in `src/bot.ts` takes over: it is also
what grades moves during game review, and what hints use.

## Layout

| File | What it is |
| --- | --- |
| `index.html` | The two screens' markup and the element ids the app binds to |
| `style.css` | The whole look: variables, home, board, seats, clocks, dialogs, breakpoints |
| `src/app.ts` | Screens, state, interaction, clocks, bot scheduling, dialogs, saving |
| `src/board.ts` | The board: 64 squares, piece sprites keyed by id, drag, marks, coordinates |
| `src/game.ts` | Game state, clocks, undo, review, PGN, saved games, results |
| `src/rules.ts` | Move generation, legality, checkmate, SAN, FEN, zobrist keys |
| `src/bot.ts` | The fallback search and evaluation, and the move grading used by review |
| `src/bot-worker.ts` | Runs the fallback search off the main thread |
| `src/engine.ts` | Stockfish in a worker: UCI handshake, strength levels, best move |
| `vendor/stockfish-nnue-16-single.js` | Stockfish 16 WASM loader |
| `vendor/stockfish-nnue-16-single.wasm` | Stockfish 16 WASM build |
| `src/piece-art.ts` | The twelve chess men, inlined SVG |
| `src/themes.ts` | Board palettes, bot levels, time controls |
| `src/sound.ts` | Synthesised move, capture, castle, check, promotion and result sounds |
| `src/icons.ts` | Interface icons |
| `src/rng.ts` | Seeded random numbers |
| `serve.mjs` | A dependency-free static server, for running it locally |

Compiled output goes to `js/`, which is what `index.html` loads.

## Notes

- Online play is peer-to-peer, so it needs both players to have the page open; the room code
  is not a permanent account.
- The board is played with a pointer; there is no keyboard-only way to move a piece.
- Saved games hold the move list, not the clock's sub-second state.

## Credits

The chess men are the Cburnett set from Wikimedia Commons, CC BY-SA 3.0. See `CREDITS.md`.
