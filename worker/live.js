import { DurableObject } from 'cloudflare:workers';
import show from '../show.json';

const validId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const validLabel = value => typeof value === 'string' && value.trim().length > 0;
const validGuest = value => typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

if (!validId(show.id) || !validLabel(show.name) || !Array.isArray(show.songs)
    || !show.songs.length || show.songs.some(song => !validId(song?.id) || !validLabel(song.title))) {
    throw new Error('Invalid show configuration in show.json');
}
const songs = new Map(show.songs.map(song => [song.id, song]));
const songIds = new Set(songs.keys());
if (songIds.size !== show.songs.length) throw new Error('Duplicate song IDs in show.json');

const protocol = 9;
const heartLimit = 3;
const artistPath = '/api/live/artist';
const statusPath = '/api/live/status';
const noCache = { headers: { 'Cache-Control': 'no-store' } };
const digest = value => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
let revision;
function showRevision() {
    return revision ??= digest(JSON.stringify({ show, protocol, heartLimit }))
        .then(hash => Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''));
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === artistPath) {
            if (request.method !== 'GET' && request.method !== 'POST') {
                return Response.json({ error: 'method' }, { ...noCache, status: 405 });
            }
            if (!env.ARTIST_PASSWORD) {
                return Response.json({ error: 'not-configured' }, { ...noCache, status: 503 });
            }
            const authorization = request.headers.get('Authorization');
            if (!authorization?.startsWith('Bearer ') || authorization.length > 1024
                || !crypto.subtle.timingSafeEqual(await digest(authorization.slice(7)), await digest(env.ARTIST_PASSWORD))) {
                return Response.json({ error: 'unauthorized' }, { ...noCache, status: 401 });
            }
            return env.VOTES.getByName(show.id).fetch(request);
        }
        if (url.pathname !== '/api/live/show' && url.pathname !== '/api/live/socket' && url.pathname !== statusPath) {
            return new Response('Not found', { status: 404 });
        }
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
        if (url.pathname === '/api/live/show') {
            return Response.json({ ...show, protocol, heartLimit, revision: await showRevision() }, noCache);
        }
        if (url.pathname === statusPath) return env.VOTES.getByName(show.id).fetch(request);
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response('Expected WebSocket', { status: 426 });
        }
        if (request.headers.get('Origin') !== url.origin) {
            return new Response('Unexpected origin', { status: 403 });
        }
        return env.VOTES.getByName(show.id).fetch(request);
    },
};

function send(socket, type, data) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, ...data }));
}

export class ShowVoting extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        ctx.storage.transactionSync(() => {
            this.sql.exec(`CREATE TABLE IF NOT EXISTS hearts (
                guest_id TEXT NOT NULL, song_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
                PRIMARY KEY (guest_id, song_id)
            )`);
            this.sql.exec(`CREATE TABLE IF NOT EXISTS performance (
                step INTEGER PRIMARY KEY, song_id TEXT UNIQUE, phase TEXT, current_song_id TEXT
            )`);
            const columns = this.sql.exec('PRAGMA table_info(performance)').toArray().map(column => column.name);
            if (!columns.includes('phase')) {
                this.sql.exec('ALTER TABLE performance ADD COLUMN phase TEXT');
            }
            if (!columns.includes('current_song_id')) {
                this.sql.exec('ALTER TABLE performance ADD COLUMN current_song_id TEXT');
                this.sql.exec('UPDATE performance SET current_song_id = song_id');
            }
            if (this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'votes'").toArray().length) {
                this.sql.exec('INSERT INTO hearts (guest_id, song_id, amount) SELECT guest_id, song_id, 1 FROM votes');
                this.sql.exec('DROP TABLE votes');
            }
            this.sql.exec('DELETE FROM hearts WHERE song_id NOT IN (SELECT value FROM json_each(?))',
                JSON.stringify([...songIds]));
        });
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }

    fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === artistPath) return this.artist(request);
        if (pathname === statusPath) return Response.json({ phase: this.performance().phase }, noCache);
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: client });
    }

    voteTotals() {
        return new Map(this.sql.exec('SELECT song_id, SUM(amount) AS votes FROM hearts GROUP BY song_id')
            .toArray().map(row => [row.song_id, row.votes]));
    }

    ranking(counts = this.voteTotals()) {
        const performed = new Set(this.sql.exec('SELECT song_id FROM performance').toArray().map(row => row.song_id));
        // Stable sort preserves show.json order for ties.
        return show.songs.filter(({ id }) => !performed.has(id)).map(({ id }) => ({ id, votes: counts.get(id) ?? 0 }))
            .sort((a, b) => b.votes - a.votes);
    }

    performance() {
        const latest = this.sql.exec('SELECT step, current_song_id, phase FROM performance ORDER BY step DESC LIMIT 1').toArray()[0];
        const phase = (latest?.phase ?? (latest?.current_song_id ? 'active' : 'stopped')) === 'active' ? 'active' : 'stopped';
        return { phase, step: latest?.step ?? 0, currentSongId: songIds.has(latest?.current_song_id) ? latest.current_song_id : null };
    }

    snapshot({ phase, currentSongId } = this.performance()) {
        const counts = this.voteTotals();
        return {
            phase,
            ranking: this.ranking(counts),
            currentSongId,
            currentSongVotes: currentSongId === null ? null : counts.get(currentSongId) ?? 0,
        };
    }

    artistState(revision) {
        const performance = this.performance();
        const { phase, ranking, currentSongId, currentSongVotes } = this.snapshot(performance);
        return {
            revision, step: performance.step, phase,
            currentSong: currentSongId === null ? null : { ...songs.get(currentSongId), votes: currentSongVotes },
            nextSongs: ranking.slice(0, 3).map(({ id, votes }) => ({ ...songs.get(id), votes })),
        };
    }

    async artist(request) {
        const revision = await showRevision();
        if (request.method === 'GET') return Response.json(this.artistState(revision), noCache);

        let expected;
        try {
            expected = await request.json();
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            return Response.json({ error: 'invalid-request' }, { ...noCache, status: 400 });
        }
        const action = expected?.action;
        if (typeof expected?.revision !== 'string' || !Number.isSafeInteger(expected.step)
            || (action === undefined ? expected.nextSongId !== null && !validId(expected.nextSongId)
                : !['start', 'stop', 'reset'].includes(action))) {
            return Response.json({ error: 'invalid-request' }, { ...noCache, status: 400 });
        }

        const changed = this.ctx.storage.transactionSync(() => {
            const { phase, step, currentSongId } = this.performance();
            if (expected.revision !== revision || expected.step !== step) return false;
            if (action === 'reset') {
                this.sql.exec('DELETE FROM hearts');
                this.sql.exec('DELETE FROM performance');
                this.sql.exec("INSERT INTO performance (step, phase) VALUES (?, 'stopped')", step + 1);
                return true;
            }
            if (action === 'start' || action === 'stop') {
                const nextPhase = action === 'start' ? 'active' : 'stopped';
                if (phase === nextPhase) return false;
                this.sql.exec('INSERT INTO performance (step, phase, current_song_id) VALUES (?, ?, ?)',
                    step + 1, nextPhase, currentSongId);
                return true;
            }
            const nextSongId = this.ranking()[0]?.id ?? null;
            if (expected.nextSongId !== nextSongId || (!nextSongId && !currentSongId)) return false;
            this.sql.exec('INSERT INTO performance (step, song_id, phase, current_song_id) VALUES (?, ?, ?, ?)',
                step + 1, nextSongId, phase, nextSongId);
            if (currentSongId) this.sql.exec('DELETE FROM hearts WHERE song_id = ?', currentSongId);
            return true;
        });
        if (changed) this.broadcast(revision);
        return Response.json(this.artistState(revision), { ...noCache, status: changed ? 200 : 409 });
    }

    selection(guestId) {
        const hearts = Object.fromEntries(this.sql.exec(
            'SELECT song_id, amount FROM hearts WHERE guest_id = ?', guestId
        ).toArray().map(row => [row.song_id, row.amount]));
        return { hearts, remaining: heartLimit - Object.values(hearts).reduce((sum, amount) => sum + amount, 0) };
    }

    cycleHeart(guestId, songId) {
        return this.ctx.storage.transactionSync(() => {
            if (this.performance().phase !== 'active') return 'voting-stopped';
            if (this.sql.exec('SELECT 1 FROM performance WHERE song_id = ?', songId).toArray().length) {
                return 'inactive';
            }
            const { hearts, remaining } = this.selection(guestId);
            const amount = Object.hasOwn(hearts, songId) ? hearts[songId] : 0;
            if (remaining === 0) {
                if (amount === 0) return 'limit';
                this.sql.exec('DELETE FROM hearts WHERE guest_id = ? AND song_id = ?', guestId, songId);
            } else {
                this.sql.exec(`INSERT INTO hearts (guest_id, song_id, amount) VALUES (?, ?, ?)
                    ON CONFLICT(guest_id, song_id) DO UPDATE SET amount = excluded.amount`, guestId, songId, amount + 1);
            }
        });
    }

    async webSocketMessage(socket, message) {
        if (typeof message !== 'string' || message.length > 512) {
            socket.close(1008, 'Invalid message');
            return;
        }
        let payload;
        try {
            payload = JSON.parse(message);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            socket.close(1008, 'Invalid JSON');
            return;
        }

        const currentRevision = await showRevision();
        const guest = socket.deserializeAttachment();
        if (guest ? guest.revision !== currentRevision
            : payload?.type === 'join' && (payload.protocol !== protocol || payload.revision !== currentRevision)) {
            socket.close(4001, 'Show changed');
            return;
        }
        if (!guest && payload?.type === 'join' && validGuest(payload.guestId)) {
            const { guestId } = payload;
            socket.serializeAttachment({ guestId, revision: currentRevision });
            send(socket, 'ranking', this.snapshot());
            send(socket, 'selection', this.selection(guestId));
            return;
        }
        if (!guest || payload?.type !== 'cycle-vote' || !songIds.has(payload.songId)) {
            socket.close(1008, 'Invalid vote request');
            return;
        }

        const rejection = this.cycleHeart(guest.guestId, payload.songId);
        const selection = this.selection(guest.guestId);
        if (rejection) {
            send(socket, 'selection', { ...selection, acknowledged: true, rejection });
            return;
        }
        this.broadcast(currentRevision, { guestId: guest.guestId, selection, socket });
    }

    broadcast(revision, vote) {
        const snapshot = this.snapshot();
        for (const peer of this.ctx.getWebSockets()) {
            const recipient = peer.deserializeAttachment();
            if (!recipient) continue;
            if (recipient.revision !== revision) {
                peer.close(4001, 'Show changed');
                continue;
            }
            send(peer, 'ranking', snapshot);
            if (!vote) {
                send(peer, 'selection', this.selection(recipient.guestId));
            } else if (recipient.guestId === vote.guestId) {
                send(peer, 'selection', peer === vote.socket ? { ...vote.selection, acknowledged: true } : vote.selection);
            }
        }
    }

    webSocketError(_socket, error) {
        console.warn('Live WebSocket error:', error.message);
    }
}
