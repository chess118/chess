/** Opening names and book detection, shared by the game screen and the review page. */
import type { Game } from './game.js';

export const OPENINGS: Array<{ moves: string[]; name: string }> = [
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5'], name: 'Ruy Lopez' },
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'], name: 'Ruy Lopez, Morphy Defense' },
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'], name: 'Italian Game' },
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'], name: 'Giuoco Piano' },
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'], name: 'Two Knights Defense' },
    { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4'], name: 'Scotch Game' },
    { moves: ['e4', 'e5', 'Nf3', 'Nf6'], name: 'Petrov Defense' },
    { moves: ['e4', 'e5', 'f4'], name: 'King\'s Gambit' },
    { moves: ['e4', 'c5'], name: 'Sicilian Defense' },
    { moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'], name: 'Sicilian, Najdorf' },
    { moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4'], name: 'Sicilian, Open' },
    { moves: ['e4', 'e6'], name: 'French Defense' },
    { moves: ['e4', 'c6'], name: 'Caro-Kann Defense' },
    { moves: ['e4', 'd5'], name: 'Scandinavian Defense' },
    { moves: ['e4', 'd6'], name: 'Pirc Defense' },
    { moves: ['e4', 'g6'], name: 'Modern Defense' },
    { moves: ['d4', 'd5', 'c4'], name: 'Queen\'s Gambit' },
    { moves: ['d4', 'd5', 'c4', 'dxc4'], name: 'Queen\'s Gambit Accepted' },
    { moves: ['d4', 'd5', 'c4', 'e6'], name: 'Queen\'s Gambit Declined' },
    { moves: ['d4', 'd5', 'c4', 'c6'], name: 'Slav Defense' },
    { moves: ['d4', 'Nf6', 'c4', 'g6'], name: 'King\'s Indian Defense' },
    { moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4'], name: 'Nimzo-Indian Defense' },
    { moves: ['d4', 'Nf6', 'c4', 'e6', 'g3'], name: 'Catalan Opening' },
    { moves: ['d4', 'Nf6', 'c4', 'c5'], name: 'Benoni Defense' },
    { moves: ['Nf3'], name: 'Reti Opening' },
    { moves: ['c4'], name: 'English Opening' },
    { moves: ['g3'], name: 'King\'s Fianchetto' },
    { moves: ['b3'], name: 'Larsen Opening' },
];

export function openingName(game: Game): string | null
{
    if (!game.plies.length) return null;
    const sans = game.plies.map(ply => ply.san);
    let best: string | null = null;
    let bestLen = 0;
    for (const opening of OPENINGS)
    {
        if (opening.moves.length > sans.length) continue;
        if (opening.moves.length <= bestLen) continue;
        let ok = true;
        for (let i = 0; i < opening.moves.length; i++)
        {
            if (opening.moves[i] !== sans[i]) { ok = false; break; }
        }
        if (ok) { best = opening.name; bestLen = opening.moves.length; }
    }
    return best;
}

export function isOpeningMove(sans: string[], index: number): boolean
{
    for (const opening of OPENINGS)
    {
        if (opening.moves.length <= index) continue;
        if (opening.moves[index] !== sans[index]) continue;
        let ok = true;
        for (let i = 0; i < index; i++)
        {
            if (opening.moves[i] !== sans[i]) { ok = false; break; }
        }
        if (ok) return true;
    }
    return false;
}
