/**
 * Online accounts and game requests, hosted on Supabase.
 *
 * The site is static, so the browser talks to Supabase directly with the public anon key and
 * row-level security decides what each signed-in player may read or change. Usernames are the
 * only identity: sign-up maps a username to a deterministic internal email, so no mailbox is
 * needed and the person never has to confirm anything.
 */

export type Profile = { id: string; username: string; rating: number };

export type Challenge = {
    id: string;
    challenger: string;
    opponent: string;
    status: 'pending' | 'accepted' | 'declined' | 'cancelled';
    room: string | null;
    minutes: number;
    challenger_side: 'w' | 'b';
    created_at: string;
    updated_at: string;
};

export type OnlinePlayer = { id: string; username: string; rating: number };

const SUPABASE_URL = 'https://pxohucqcpzfhqhcetipi.supabase.co';
const SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4b2h1Y3FjcHpmaHFoY2V0aXBpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY0MjA4MjcsImV4cCI6MjExMTk5NjgyN30.iOPYdMsw7T3XPtWMbDUfchrqIBtGHkyCVie7Qy5JF-o';
const EMAIL_DOMAIN = 'players.checkmate.app';

declare global
{
    interface Window
    {
        supabase?: { createClient: (url: string, key: string, options?: Record<string, unknown>) => any };
    }
}

let client: any = null;

function makeClient(): any | null
{
    if (client) return client;
    const factory = window.supabase?.createClient;
    if (!factory) return null;
    client = factory(SUPABASE_URL, SUPABASE_ANON, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    return client;
}

async function ready(): Promise<any>
{
    const now = makeClient();
    if (now) return now;
    await new Promise<void>(resolve =>
    {
        if (document.readyState === 'complete') { resolve(); return; }
        window.addEventListener('load', () => resolve(), { once: true });
    });
    const later = makeClient();
    if (!later) throw new Error('Online play could not start. Check your connection and reload.');
    return later;
}

export function normalizeUsername(name: string): string
{
    return name.trim().toLowerCase();
}

export function validUsername(name: string): boolean
{
    return /^[A-Za-z0-9_]{3,16}$/.test(name.trim());
}

function emailFor(name: string): string
{
    return `${normalizeUsername(name)}@${EMAIL_DOMAIN}`;
}

function authMessage(message: string): string
{
    const text = message.toLowerCase();
    if (text.includes('already registered')) return 'That name is taken. Pick another one.';
    if (text.includes('rate limit') || text.includes('security purposes')) return 'Too many attempts. Wait a moment and try again.';
    return 'Could not start online play. Check your connection and try again.';
}

function asProfile(row: any): Profile | null
{
    if (!row || typeof row.id !== 'string' || typeof row.username !== 'string') return null;
    return { id: row.id, username: row.username, rating: Number(row.rating) || 800 };
}

export async function profileById(id: string): Promise<Profile | null>
{
    const sb = await ready();
    const { data, error } = await sb.from('profiles').select('id, username, rating').eq('id', id).maybeSingle();
    if (error) return null;
    return asProfile(data);
}

export async function findProfile(username: string): Promise<Profile | null>
{
    const name = normalizeUsername(username);
    if (!name) return null;
    const sb = await ready();
    const { data, error } = await sb.from('profiles').select('id, username, rating').eq('username_lower', name).maybeSingle();
    if (error) return null;
    return asProfile(data);
}

export async function currentProfile(): Promise<Profile | null>
{
    const sb = await ready();
    const { data } = await sb.auth.getSession();
    const id = data.session?.user?.id;
    if (!id) return null;
    return profileById(id);
}

/** Passwords the site generated for this browser's names, so a name alone can sign back in. */
const LOGINS_KEY = 'checkmate.logins.v1';
/** The name to bring back on the next visit, and the one the player signed out of. */
const LAST_KEY = 'checkmate.lastname.v1';
const SIGNED_OUT_KEY = 'checkmate.signedout.v1';

function readLogins(): Record<string, string>
{
    try
    {
        const raw = JSON.parse(localStorage.getItem(LOGINS_KEY) ?? '{}');
        return raw && typeof raw === 'object' ? raw as Record<string, string> : {};
    }
    catch
    {
        return {};
    }
}

function rememberLogin(name: string, password: string): void
{
    const logins = readLogins();
    logins[normalizeUsername(name)] = password;
    try { localStorage.setItem(LOGINS_KEY, JSON.stringify(logins)); } catch { /* private mode */ }
}

function freshPassword(): string
{
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ? `${uuid}-${uuid.slice(0, 8)}` : `pw-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Name-only entry. An existing name on this browser signs back in; a free name starts a player;
 * a name somebody else already claimed needs its password (when one was set).
 */
export async function enterOnline(username: string, password?: string): Promise<{ profile?: Profile; error?: string }>
{
    const name = username.trim();
    if (!validUsername(name)) return { error: 'Pick a name with 3–16 letters, numbers or underscores.' };
    const typed = password?.trim() ?? '';

    const sb = await ready();
    try
    {
        localStorage.removeItem(SIGNED_OUT_KEY);
        localStorage.setItem(LAST_KEY, normalizeUsername(name));
    }
    catch { /* private mode */ }

    const saved = readLogins()[normalizeUsername(name)];
    const secrets = [saved, typed].filter((secret, at, all): secret is string => !!secret && all.indexOf(secret) === at);
    for (const secret of secrets)
    {
        const { data, error } = await sb.auth.signInWithPassword({ email: emailFor(name), password: secret });
        if (!error && data.user)
        {
            const profile = await profileById(data.user.id);
            if (profile)
            {
                rememberLogin(name, secret);
                return { profile };
            }
        }
    }

    const taken = await findProfile(name);
    if (taken) return { error: typed ? 'Wrong password for that name.' : 'That name belongs to another browser. Add its password, or pick a different name.' };

    const secret = typed || freshPassword();
    const { data, error } = await sb.auth.signUp({
        email: emailFor(name),
        password: secret,
        options: { data: { username: name } },
    });
    if (error) return { error: authMessage(error.message) };
    if (!data.user || !data.session) return { error: 'Could not start online play. Try again.' };

    const { error: insertError } = await sb.from('profiles').insert({
        id: data.user.id,
        username: name,
        username_lower: normalizeUsername(name),
    });
    if (insertError)
    {
        await sb.auth.signOut();
        return { error: insertError.code === '23505' ? 'That name belongs to another browser. Pick a different one.' : 'Could not save your name.' };
    }
    rememberLogin(name, secret);
    return { profile: { id: data.user.id, username: name, rating: 800 } };
}

/** Give the signed-in name a password, so it can be used on another device. Optional. */
export async function setPassword(password: string): Promise<{ error?: string }>
{
    const clean = password.trim();
    if (clean.length < 6) return { error: 'Use at least 6 characters.' };
    const sb = await ready();
    const { data } = await sb.auth.getSession();
    if (!data.session?.user) return { error: 'Play online first.' };
    const { error } = await sb.auth.updateUser({ password: clean });
    if (error) return { error: authMessage(error.message) };
    const me = await currentProfile();
    if (me) rememberLogin(me.username, clean);
    return {};
}

export async function signOut(): Promise<void>
{
    const me = await currentProfile();
    const sb = await ready();
    await sb.auth.signOut();
    if (me) try { localStorage.setItem(SIGNED_OUT_KEY, normalizeUsername(me.username)); } catch { /* private mode */ }
}

/** Bring back the name this browser used last, so online play never asks again. */
export async function restoreSession(): Promise<Profile | null>
{
    const me = await currentProfile();
    if (me)
    {
        try { localStorage.setItem(LAST_KEY, normalizeUsername(me.username)); } catch { /* private mode */ }
        return me;
    }
    const last = localStorage.getItem(LAST_KEY);
    if (!last || last === localStorage.getItem(SIGNED_OUT_KEY)) return null;
    if (!readLogins()[last]) return null;
    const { profile } = await enterOnline(last);
    return profile ?? null;
}

export async function sendChallenge(target: Profile, minutes: number, side: 'w' | 'b'): Promise<{ challenge?: Challenge; error?: string }>
{
    const sb = await ready();
    const { data: session } = await sb.auth.getSession();
    const me = session?.session?.user?.id;
    if (!me) return { error: 'Choose a name first.' };
    if (target.id === me) return { error: 'That is you.' };

    // Only one live request between the same two players.
    await sb.from('challenges')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('challenger', me).eq('opponent', target.id).eq('status', 'pending');

    const { data, error } = await sb.from('challenges')
        .insert({ challenger: me, opponent: target.id, minutes, challenger_side: side })
        .select()
        .single();
    if (error) return { error: 'Could not send the request. Try again.' };
    return { challenge: data as Challenge };
}

export async function answerChallenge(id: string, status: 'accepted' | 'declined' | 'cancelled', room?: string): Promise<{ error?: string }>
{
    const sb = await ready();
    const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
    if (room) patch.room = room;
    const { error } = await sb.from('challenges').update(patch).eq('id', id);
    return error ? { error: 'Could not answer the request.' } : {};
}

export async function pendingIncoming(): Promise<Challenge[]>
{
    const sb = await ready();
    const { data: session } = await sb.auth.getSession();
    const me = session?.session?.user?.id;
    if (!me) return [];
    const { data } = await sb.from('challenges')
        .select('*')
        .eq('opponent', me)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(5);
    return (data ?? []) as Challenge[];
}

/** Live inserts/updates on the player's own challenges. Returns an unsubscribe function. */
export function watchChallenges(onRow: (row: Challenge) => void): () => void
{
    const channel = makeClient().channel('challenges-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'challenges' }, (payload: any) =>
        {
            if (payload?.new?.id) onRow(payload.new as Challenge);
        })
        .subscribe();
    return () => { try { void makeClient().removeChannel(channel); } catch { /* gone */ } };
}

/** Presence: who is on the site right now. Returns an unsubscribe function. */
export function joinLobby(profile: Profile, onPlayers: (players: OnlinePlayer[]) => void): () => void
{
    const sb = makeClient();
    if (!sb) return () => { /* nothing to stop */ };
    const channel = sb.channel('lobby', { config: { presence: { key: profile.id } } });
    channel.on('presence', { event: 'sync' }, () =>
    {
        const state = channel.presenceState() as Record<string, Array<{ username?: string; rating?: number }>>;
        const players: OnlinePlayer[] = [];
        for (const [id, metas] of Object.entries(state))
        {
            const meta = metas?.[0];
            if (!meta?.username) continue;
            players.push({ id, username: meta.username, rating: Number(meta.rating) || 800 });
        }
        players.sort((a, b) => a.username.localeCompare(b.username));
        onPlayers(players);
    });
    channel.subscribe((status: string) =>
    {
        if (status === 'SUBSCRIBED') void channel.track({ username: profile.username, rating: profile.rating });
    });
    return () => { try { void sb.removeChannel(channel); } catch { /* gone */ } };
}
