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
const songIds = new Set(show.songs.map(song => song.id));
if (songIds.size !== show.songs.length) throw new Error('Duplicate song IDs in show.json');

let revision;
function showRevision() {
    return revision ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(show)))
        .then(hash => Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''));
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== '/api/live/show' && url.pathname !== '/api/live/socket') {
            return new Response('Not found', { status: 404 });
        }
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
        if (url.pathname === '/api/live/show') {
            return Response.json({ ...show, revision: await showRevision() }, {
                headers: { 'Cache-Control': 'no-store' },
            });
        }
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
        this.sql.exec('CREATE TABLE IF NOT EXISTS votes (guest_id TEXT PRIMARY KEY, song_id TEXT NOT NULL)');
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }

    fetch() {
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: client });
    }

    ranking() {
        const counts = new Map(this.sql.exec('SELECT song_id, COUNT(*) AS votes FROM votes GROUP BY song_id')
            .toArray().map(row => [row.song_id, row.votes]));
        // Stable sort preserves show.json order for ties.
        return show.songs.map(({ id }) => ({ id, votes: counts.get(id) ?? 0 }))
            .sort((a, b) => b.votes - a.votes);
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
            : payload?.type === 'join' && payload.revision !== currentRevision) {
            socket.close(4001, 'Show changed');
            return;
        }
        if (!guest && payload?.type === 'join' && validGuest(payload.guestId)) {
            const { guestId } = payload;
            socket.serializeAttachment({ guestId, revision: currentRevision });
            const selected = this.sql.exec('SELECT song_id FROM votes WHERE guest_id = ?', guestId).toArray()[0];
            send(socket, 'ranking', { ranking: this.ranking() });
            send(socket, 'selection', { songId: songIds.has(selected?.song_id) ? selected.song_id : null });
            return;
        }
        if (!guest || payload?.type !== 'vote' || (payload.songId !== null && !songIds.has(payload.songId))) {
            socket.close(1008, 'Invalid vote request');
            return;
        }

        const { songId } = payload;
        if (songId === null) {
            this.sql.exec('DELETE FROM votes WHERE guest_id = ?', guest.guestId);
        } else {
            this.sql.exec(`INSERT INTO votes (guest_id, song_id) VALUES (?, ?)
                ON CONFLICT(guest_id) DO UPDATE SET song_id = excluded.song_id`, guest.guestId, songId);
        }

        const ranking = this.ranking();
        for (const peer of this.ctx.getWebSockets()) {
            const recipient = peer.deserializeAttachment();
            if (!recipient) continue;
            if (recipient.revision !== currentRevision) {
                peer.close(4001, 'Show changed');
                continue;
            }
            send(peer, 'ranking', { ranking });
            if (recipient.guestId === guest.guestId) send(peer, 'selection', { songId });
        }
    }

    webSocketError(_socket, error) {
        console.warn('Live WebSocket error:', error.message);
    }
}
