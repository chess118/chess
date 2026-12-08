/**
 * Online accounts and game requests, hosted on Supabase.
 *
 * The site is static, so the browser talks to Supabase directly with the public anon key and
 * row-level security decides what each signed-in player may read or change. Usernames are the
 * only identity: sign-up maps a username to a deterministic internal email, so no mailbox is
 * needed and the person never has to confirm anything.
 */
const SUPABASE_URL = 'https://pxohucqcpzfhqhcetipi.supabase.co';
const SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4b2h1Y3FjcHpoZmhxY2V0aXBpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY0MjA4MjcsImV4cCI6MjExMTk5NjgyN30.iOPYdMsw7T3XPtWMbDUfchrqIBtGHkyCVie7Qy5JF-o';
const EMAIL_DOMAIN = 'players.checkmate.app';
let client = null;
function makeClient() {
    if (client)
        return client;
    const factory = window.supabase?.createClient;
    if (!factory)
        return null;
    client = factory(SUPABASE_URL, SUPABASE_ANON, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    return client;
}
async function ready() {
    const now = makeClient();
    if (now)
        return now;
    await new Promise(resolve => {
        if (document.readyState === 'complete') {
            resolve();
            return;
        }
        window.addEventListener('load', () => resolve(), { once: true });
    });
    const later = makeClient();
    if (!later)
        throw new Error('Online play could not start. Check your connection and reload.');
    return later;
}
export function normalizeUsername(name) {
    return name.trim().toLowerCase();
}
export function validUsername(name) {
    return /^[A-Za-z0-9_]{3,16}$/.test(name.trim());
}
function emailFor(name) {
    return `${normalizeUsername(name)}@${EMAIL_DOMAIN}`;
}
function authMessage(message) {
    const text = message.toLowerCase();
    if (text.includes('already registered'))
        return 'That username is taken.';
    if (text.includes('password'))
        return 'Use a password with at least 6 characters.';
    if (text.includes('rate limit') || text.includes('security purposes'))
        return 'Too many attempts. Wait a moment and try again.';
    return 'Could not sign in. Check the username and password.';
}
function asProfile(row) {
    if (!row || typeof row.id !== 'string' || typeof row.username !== 'string')
        return null;
    return { id: row.id, username: row.username, rating: Number(row.rating) || 800 };
}
export async function profileById(id) {
    const sb = await ready();
    const { data, error } = await sb.from('profiles').select('id, username, rating').eq('id', id).maybeSingle();
    if (error)
        return null;
    return asProfile(data);
}
export async function findProfile(username) {
    const name = normalizeUsername(username);
    if (!name)
        return null;
    const sb = await ready();
    const { data, error } = await sb.from('profiles').select('id, username, rating').eq('username_lower', name).maybeSingle();
    if (error)
        return null;
    return asProfile(data);
}
export async function currentProfile() {
    const sb = await ready();
    const { data } = await sb.auth.getSession();
    const id = data.session?.user?.id;
    if (!id)
        return null;
    return profileById(id);
}
export async function signUp(username, password) {
    const name = username.trim();
    if (!validUsername(name))
        return { error: 'Use 3–16 letters, numbers or underscores.' };
    if (password.length < 6)
        return { error: 'Use a password with at least 6 characters.' };
    const sb = await ready();
    if (await findProfile(name))
        return { error: 'That username is taken.' };
    const { data, error } = await sb.auth.signUp({
        email: emailFor(name),
        password,
        options: { data: { username: name } },
    });
    if (error)
        return { error: authMessage(error.message) };
    if (!data.user || !data.session)
        return { error: 'Could not create the account. Try again.' };
    const { error: insertError } = await sb.from('profiles').insert({
        id: data.user.id,
        username: name,
        username_lower: normalizeUsername(name),
    });
    if (insertError) {
        await sb.auth.signOut();
        return { error: insertError.code === '23505' ? 'That username is taken.' : 'Could not save your username.' };
    }
    return { profile: { id: data.user.id, username: name, rating: 800 } };
}
export async function signIn(username, password) {
    const name = username.trim();
    if (!name || !password)
        return { error: 'Enter your username and password.' };
    const sb = await ready();
    const { data, error } = await sb.auth.signInWithPassword({ email: emailFor(name), password });
    if (error || !data.user)
        return { error: 'Wrong username or password.' };
    const profile = await profileById(data.user.id);
    if (!profile) {
        await sb.auth.signOut();
        return { error: 'That account has no player profile.' };
    }
    return { profile };
}
export async function signOut() {
    const sb = await ready();
    await sb.auth.signOut();
}
export async function sendChallenge(target, minutes, side) {
    const sb = await ready();
    const { data: session } = await sb.auth.getSession();
    const me = session?.session?.user?.id;
    if (!me)
        return { error: 'Sign in first.' };
    if (target.id === me)
        return { error: 'That is you.' };
    // Only one live request between the same two players.
    await sb.from('challenges')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('challenger', me).eq('opponent', target.id).eq('status', 'pending');
    const { data, error } = await sb.from('challenges')
        .insert({ challenger: me, opponent: target.id, minutes, challenger_side: side })
        .select()
        .single();
    if (error)
        return { error: 'Could not send the request. Try again.' };
    return { challenge: data };
}
export async function answerChallenge(id, status, room) {
    const sb = await ready();
    const patch = { status, updated_at: new Date().toISOString() };
    if (room)
        patch.room = room;
    const { error } = await sb.from('challenges').update(patch).eq('id', id);
    return error ? { error: 'Could not answer the request.' } : {};
}
export async function pendingIncoming() {
    const sb = await ready();
    const { data: session } = await sb.auth.getSession();
    const me = session?.session?.user?.id;
    if (!me)
        return [];
    const { data } = await sb.from('challenges')
        .select('*')
        .eq('opponent', me)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(5);
    return (data ?? []);
}
/** Live inserts/updates on the player's own challenges. Returns an unsubscribe function. */
export function watchChallenges(onRow) {
    const channel = makeClient().channel('challenges-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'challenges' }, (payload) => {
        if (payload?.new?.id)
            onRow(payload.new);
    })
        .subscribe();
    return () => { try {
        void makeClient().removeChannel(channel);
    }
    catch { /* gone */ } };
}
/** Presence: who is on the site right now. Returns an unsubscribe function. */
export function joinLobby(profile, onPlayers) {
    const sb = makeClient();
    if (!sb)
        return () => { };
    const channel = sb.channel('lobby', { config: { presence: { key: profile.id } } });
    channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        const players = [];
        for (const [id, metas] of Object.entries(state)) {
            const meta = metas?.[0];
            if (!meta?.username)
                continue;
            players.push({ id, username: meta.username, rating: Number(meta.rating) || 800 });
        }
        players.sort((a, b) => a.username.localeCompare(b.username));
        onPlayers(players);
    });
    channel.subscribe((status) => {
        if (status === 'SUBSCRIBED')
            void channel.track({ username: profile.username, rating: profile.rating });
    });
    return () => { try {
        void sb.removeChannel(channel);
    }
    catch { /* gone */ } };
}
