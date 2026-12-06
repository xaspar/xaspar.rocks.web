import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { unstable_dev } from 'wrangler';

const demo = {
    id: 'test-show',
    name: 'Testshow',
    songs: [
        { id: 'first', title: 'Erster Song' },
        { id: 'second', title: 'Zweiter Song' },
        { id: 'third', title: 'Dritter Song' },
    ],
};

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'xaspar-live-test-'));
    let worker;
    t.after(async () => {
        await worker?.stop();
        await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(root, 'worker'));
    await copyFile(new URL('../wrangler.jsonc', import.meta.url), join(root, 'wrangler.jsonc'));
    await cp(new URL('../public/', import.meta.url), join(root, 'public'), { recursive: true });

    return async (show = demo, legacySource, vars) => {
        await worker?.stop();
        worker = undefined;
        await writeFile(join(root, 'show.json'), JSON.stringify(show));
        const entry = join(root, 'worker', 'live.js');
        if (legacySource) await writeFile(entry, legacySource);
        else await copyFile(new URL('../worker/live.js', import.meta.url), entry);
        worker = await unstable_dev(entry, {
            config: join(root, 'wrangler.jsonc'),
            ip: '127.0.0.1',
            port: 0,
            persist: true,
            persistTo: join(root, '.wrangler', 'test-state'),
            logLevel: 'error',
            vars,
        });
        const origin = `http://${worker.address}:${worker.port}`;
        const response = await fetch(`${origin}/api/live/show`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        return { origin, show: await response.json() };
    };
}

async function openClient(t, origin) {
    const url = new URL('/api/live/socket', origin);
    url.protocol = 'ws:';
    const socket = new WebSocket(url, { headers: { Origin: origin } });
    const options = { signal: t.signal };
    const messages = on(socket, 'message', options);
    t.after(() => socket.close());
    await once(socket, 'open', options);

    return {
        send: (type, data) => socket.send(JSON.stringify({ type, ...data })),
        async next() {
            const { value: [event] } = await messages.next();
            return event.data === 'pong' ? event.data : JSON.parse(event.data);
        },
        ping: () => socket.send('ping'),
        closed: () => once(socket, 'close', options),
    };
}

async function joinShow(t, server, guestId = randomUUID()) {
    const client = await openClient(t, server.origin);
    client.send('join', { guestId, protocol: server.show.protocol, revision: server.show.revision });
    return client;
}

function ranking(...songs) {
    return {
        type: 'ranking', phase: 'active', ranking: songs.map(([id, votes]) => ({ id, votes })),
        currentSongId: null, currentSongVotes: null,
    };
}

function liveRanking(currentSongId, currentSongVotes, ...songs) {
    return { ...ranking(...songs), currentSongId, currentSongVotes };
}

function selection(hearts, remaining, extra) {
    return { type: 'selection', hearts, remaining, ...extra };
}

async function expectSnapshot(client, expectedRanking, expectedSelection) {
    assert.deepEqual(await client.next(), expectedRanking);
    assert.deepEqual(await client.next(), expectedSelection);
}

const [first, second, third] = demo.songs.map(song => song.id);
const empty = ranking([first, 0], [second, 0], [third, 0]);
const noHearts = selection({}, 3);
const ack = { acknowledged: true };
const password = randomUUID();
const vars = { ARTIST_PASSWORD: password };

function artist(server, action, token = password) {
    return fetch(`${server.origin}/api/live/artist`, {
        method: action ? 'POST' : 'GET',
        headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
        body: action && JSON.stringify(action),
    });
}

const lifecycle = ({ revision, step }, action) => ({ revision, step, action });

async function changePhase(server, action, state) {
    state ??= await (await artist(server)).json();
    const response = await artist(server, lifecycle(state, action));
    assert.equal(response.status, 200);
    return response.json();
}

test('two guests receive the live ranking and only their own selection', { timeout: 30000 }, async t => {
    const start = await fixture(t);
    const server = await start(demo, undefined, vars);
    assert.match(await (await fetch(server.origin)).text(), /<a href="live\.html">XasPar LIVE<\/a>/);
    assert.match(await (await fetch(`${server.origin}/live.html`)).text(),
        /<h1><img\b[^>]*src="img\/logo\.xaspar\.live\.beams\.png"[^>]*alt="XasPar LIVE"[^>]*><\/h1>/);
    for (const path of ['/live.js', '/script.js', '/styles.css', '/img/logo.xaspar.png', '/img/qr-code.xaspar.png',
        '/img/logo.xaspar.live.beams.png', '/datenschutz.html', '/impressum.html', '/print.html']) {
        assert.equal((await fetch(`${server.origin}${path}`)).status, 200, path);
    }
    assert.equal((await fetch(`${server.origin}/worker/live.js`)).status, 404);
    assert.equal((await fetch(`${server.origin}/show.json`)).status, 404);
    const guestId = randomUUID();
    const alice = await joinShow(t, server, guestId);
    const bob = await joinShow(t, server);
    const stopped = { ...empty, phase: 'stopped' };
    await expectSnapshot(alice, stopped, noHearts);
    await expectSnapshot(bob, stopped, noHearts);
    alice.send('cycle-vote', { songId: second });
    assert.deepEqual(await alice.next(), selection({}, 3, { ...ack, rejection: 'voting-stopped' }));
    bob.ping();
    assert.equal(await bob.next(), 'pong');
    const started = await changePhase(server, 'start');
    assert.equal(started.phase, 'active');
    assert.equal(started.currentSong, null);
    assert.equal((await artist(server, lifecycle(started, 'start'))).status, 409);
    await expectSnapshot(alice, empty, noHearts);
    await expectSnapshot(bob, empty, noHearts);

    alice.send('cycle-vote', { songId: second });
    const secondLeads = ranking([second, 1], [first, 0], [third, 0]);
    await expectSnapshot(alice, secondLeads, selection({ [second]: 1 }, 2, ack));
    assert.deepEqual(await bob.next(), secondLeads);
    bob.ping();
    assert.equal(await bob.next(), 'pong');

    bob.send('cycle-vote', { songId: first });
    const tied = ranking([first, 1], [second, 1], [third, 0]);
    await expectSnapshot(bob, tied, selection({ [first]: 1 }, 2, ack));
    assert.deepEqual(await alice.next(), tied);

    const reloadedAlice = await joinShow(t, server, guestId);
    await expectSnapshot(reloadedAlice, tied, selection({ [second]: 1 }, 2));
    reloadedAlice.send('cycle-vote', { songId: second });
    const stacked = ranking([second, 2], [first, 1], [third, 0]);
    await expectSnapshot(reloadedAlice, stacked, selection({ [second]: 2 }, 1, ack));
    await expectSnapshot(alice, stacked, selection({ [second]: 2 }, 1));
    assert.deepEqual(await bob.next(), stacked);

    alice.send('cycle-vote', { songId: second });
    reloadedAlice.send('cycle-vote', { songId: second });
    const full = ranking([second, 3], [first, 1], [third, 0]);
    const reset = ranking([first, 1], [second, 0], [third, 0]);
    assert.deepEqual(await bob.next(), full);
    assert.deepEqual(await bob.next(), reset);
    const firstAcknowledgements = [];
    for (const client of [alice, reloadedAlice]) {
        assert.deepEqual(await client.next(), full);
        const filled = await client.next();
        const acknowledgedFill = filled.acknowledged === true;
        firstAcknowledgements.push(acknowledgedFill);
        assert.deepEqual(filled, selection({ [second]: 3 }, 0, acknowledgedFill ? ack : undefined));
        await expectSnapshot(client, reset, selection({}, 3, acknowledgedFill ? undefined : ack));
    }
    assert.deepEqual(firstAcknowledgements.sort(), [false, true]);

    async function click(songId, expectedRanking, hearts, remaining) {
        alice.send('cycle-vote', { songId });
        await expectSnapshot(alice, expectedRanking, selection(hearts, remaining, ack));
        await expectSnapshot(reloadedAlice, expectedRanking, selection(hearts, remaining));
        assert.deepEqual(await bob.next(), expectedRanking);
    }

    const both = { [first]: 1, [second]: 2 };
    const firstLeads = ranking([first, 2], [second, 0], [third, 0]);
    const sharedLead = ranking([first, 2], [second, 2], [third, 0]);
    await click(first, firstLeads, { [first]: 1 }, 2);
    await click(second, ranking([first, 2], [second, 1], [third, 0]), { [first]: 1, [second]: 1 }, 1);
    await click(second, sharedLead, both, 0);

    alice.send('cycle-vote', { songId: third });
    assert.deepEqual(await alice.next(), selection(both, 0, { ...ack, rejection: 'limit' }));
    await click(second, firstLeads, { [first]: 1 }, 2);

    const closed = alice.closed();
    alice.send('cycle-vote', { songId: 'not-in-show' });
    assert.equal((await closed)[0].code, 1008);
    await expectSnapshot(await joinShow(t, server, guestId), firstLeads, selection({ [first]: 1 }, 2));
});

test('a configuration change requests a reload; a new show ID starts empty', { timeout: 60000 }, async t => {
    const start = await fixture(t);
    const guestId = randomUUID();
    const voted = ranking([third, 1], [first, 0], [second, 0]);
    let oldRevision;

    await t.test('save a vote', async stage => {
        const server = await start(demo, undefined, vars);
        await changePhase(server, 'start');
        oldRevision = server.show.revision;
        const client = await joinShow(stage, server, guestId);
        await expectSnapshot(client, empty, noHearts);
        client.send('cycle-vote', { songId: third });
        await expectSnapshot(client, voted, selection({ [third]: 1 }, 2, ack));
    });

    await t.test('reject an outdated page and preserve votes for the same show ID', async stage => {
        const server = await start({ ...demo, name: `${demo.name} (aktualisiert)` });
        assert.notEqual(server.show.revision, oldRevision);
        const staleClient = await openClient(stage, server.origin);
        const closed = staleClient.closed();
        staleClient.send('join', { guestId, protocol: server.show.protocol, revision: oldRevision });
        assert.equal((await closed)[0].code, 4001);
        await expectSnapshot(await joinShow(stage, server, guestId), voted, selection({ [third]: 1 }, 2));
    });

    await t.test('the same guest has no vote in the new show', async stage => {
        const server = await start({ ...demo, id: `${demo.id}-next` });
        await expectSnapshot(await joinShow(stage, server, guestId), { ...empty, phase: 'stopped' }, noHearts);
    });
});

test('legacy votes and playback survive migration; legacy clients must reload', { timeout: 30000 }, async t => {
    const start = await fixture(t);
    const guestId = randomUUID();
    const legacy = await start(demo, `
        import { DurableObject } from 'cloudflare:workers';
        export class ShowVoting extends DurableObject {
            fetch() {
                const sql = this.ctx.storage.sql;
                sql.exec('CREATE TABLE votes (guest_id TEXT PRIMARY KEY, song_id TEXT NOT NULL)');
                sql.exec('INSERT INTO votes VALUES (?, ?)', ${JSON.stringify(guestId)}, ${JSON.stringify(first)});
                sql.exec('CREATE TABLE performance (step INTEGER PRIMARY KEY, song_id TEXT UNIQUE, phase TEXT)');
                sql.exec("INSERT INTO performance VALUES (1, 'third', 'active')");
                return Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
            }
        }
        export default {
            fetch(request, env) { return env.VOTES.getByName(${JSON.stringify(demo.id)}).fetch(request); }
        };
    `);
    assert.equal(legacy.show.protocol, undefined);
    const server = await start(demo, undefined, vars);
    const stale = await openClient(t, server.origin);
    const closed = stale.closed();
    stale.send('join', { guestId, revision: server.show.revision });
    assert.equal((await closed)[0].code, 4001);
    const previous = await openClient(t, server.origin);
    const previousClosed = previous.closed();
    previous.send('join', { guestId, protocol: 8, revision: server.show.revision });
    assert.equal((await previousClosed)[0].code, 4001);
    const client = await joinShow(t, server, guestId);
    await expectSnapshot(client, liveRanking(third, 0, [first, 1], [second, 0]), selection({ [first]: 1 }, 2));
    client.send('cycle-vote', { songId: first });
    await expectSnapshot(client, liveRanking(third, 0, [first, 2], [second, 0]), selection({ [first]: 2 }, 1, ack));
});

test('only the artist controls the show; hearts stay assigned until their song stops', { timeout: 60000 }, async t => {
    const start = await fixture(t);
    const guestId = randomUUID();
    const fourth = 'fourth';
    const show = { ...demo, songs: [...demo.songs, { id: fourth, title: 'Vierter Song' }] };
    const server = await start(show, undefined, vars);
    assert.doesNotMatch(await (await fetch(`${server.origin}/live.html`)).text(), /href="[^"]*next(?:\.html)?"/);
    assert.match(await (await fetch(`${server.origin}/next.html`)).text(), /Next Song/);

    const request = (state, nextSongId = state.nextSongs[0]?.id ?? null) =>
        ({ revision: state.revision, step: state.step, nextSongId });
    async function advance(server, state) {
        const response = await artist(server, request(state));
        assert.equal(response.status, 200);
        return response.json();
    }

    async function expectPublicPhase(server, phase) {
        const response = await fetch(`${server.origin}/api/live/status`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await response.json(), { phase });
    }

    assert.equal((await artist(server, undefined, '')).status, 401);
    const inactive = await (await artist(server)).json();
    assert.equal(inactive.phase, 'stopped');
    await expectPublicPhase(server, 'stopped');
    assert.equal((await artist(server, lifecycle(inactive, 'start'), '')).status, 401);
    assert.equal((await artist(server, request(inactive, null))).status, 409);
    const state = await changePhase(server, 'start', inactive);
    await expectPublicPhase(server, 'active');
    assert.deepEqual(state.nextSongs.map(song => song.id), [first, second, third]);
    assert.equal(state.currentSong, null);
    assert.equal((await artist(server, request(state), randomUUID())).status, 401);

    let playingThird;
    await t.test('move the leader live without refunding its hearts; prevent a duplicate switch', async stage => {
        const guest = await joinShow(stage, server, guestId);
        await expectSnapshot(guest, ranking([first, 0], [second, 0], [third, 0], [fourth, 0]), noHearts);
        guest.send('cycle-vote', { songId: second });
        await expectSnapshot(guest, ranking([second, 1], [first, 0], [third, 0], [fourth, 0]), selection({ [second]: 1 }, 2, ack));
        guest.send('cycle-vote', { songId: third });
        await expectSnapshot(guest, ranking([second, 1], [third, 1], [first, 0], [fourth, 0]),
            selection({ [second]: 1, [third]: 1 }, 1, ack));
        const other = await joinShow(stage, server);
        await expectSnapshot(other, ranking([second, 1], [third, 1], [first, 0], [fourth, 0]), noHearts);
        other.send('cycle-vote', { songId: second });
        const combined = ranking([second, 2], [third, 1], [first, 0], [fourth, 0]);
        await expectSnapshot(other, combined, selection({ [second]: 1 }, 2, ack));
        assert.deepEqual(await guest.next(), combined);
        const stale = await artist(server, request(state));
        assert.equal(stale.status, 409);
        const updated = await stale.json();
        assert.deepEqual(updated.nextSongs.map(({ id, votes }) => [id, votes]), [[second, 2], [third, 1], [first, 0]]);
        const responses = await Promise.all([artist(server, request(updated)), artist(server, request(updated))]);
        assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
        const playingSecond = await responses.find(response => response.ok).json();
        assert.equal(playingSecond.currentSong.id, second);
        assert.equal(playingSecond.currentSong.votes, 2);
        const secondLive = liveRanking(second, 2, [third, 1], [first, 0], [fourth, 0]);
        await expectSnapshot(guest, secondLive, selection({ [second]: 1, [third]: 1 }, 1));
        await expectSnapshot(other, secondLive, selection({ [second]: 1 }, 2));
        guest.send('cycle-vote', { songId: second });
        assert.deepEqual(await guest.next(), selection({ [second]: 1, [third]: 1 }, 1, { ...ack, rejection: 'inactive' }));
        playingThird = await advance(server, playingSecond);
        assert.equal(playingThird.currentSong.id, third);
        assert.equal(playingThird.currentSong.votes, 1);
        await expectSnapshot(guest, liveRanking(third, 1, [first, 0], [fourth, 0]), selection({ [third]: 1 }, 2));
        await expectSnapshot(other, liveRanking(third, 1, [first, 0], [fourth, 0]), noHearts);
    });

    await t.test('resume after a restart and finish the final song independently of voting', async stage => {
        const restarted = await start(show, undefined, vars);
        const guest = await joinShow(stage, restarted, guestId);
        await expectSnapshot(guest, liveRanking(third, 1, [first, 0], [fourth, 0]), selection({ [third]: 1 }, 2));
        assert.deepEqual(await (await artist(restarted)).json(), playingThird);
        const playingFirst = await advance(restarted, playingThird);
        assert.equal(playingFirst.currentSong.votes, 0);
        await expectSnapshot(guest, liveRanking(first, 0, [fourth, 0]), noHearts);
        guest.send('cycle-vote', { songId: fourth });
        await expectSnapshot(guest, liveRanking(first, 0, [fourth, 1]), selection({ [fourth]: 1 }, 2, ack));
        const playingFourth = await advance(restarted, playingFirst);
        await expectSnapshot(guest, liveRanking(fourth, 1), selection({ [fourth]: 1 }, 2));
        assert.equal(playingFourth.currentSong.id, fourth);
        assert.deepEqual(playingFourth.nextSongs, []);
        const finished = await advance(restarted, playingFourth);
        await expectSnapshot(guest, ranking(), noHearts);
        assert.equal(finished.currentSong, null);
        assert.equal((await artist(restarted, request(finished))).status, 409);
    });

    await t.test('reset restores the configured ranking and clears all guests’ votes and current song', async stage => {
        const active = await start(show, undefined, vars);
        const reset = state => ({ action: 'reset', revision: state.revision, step: state.step });
        const initial = ranking([first, 0], [second, 0], [third, 0], [fourth, 0]);
        const inactive = { ...initial, phase: 'stopped' };
        const finished = await (await artist(active)).json();
        assert.equal(finished.phase, 'active');
        const boot = await artist(active, reset(finished));
        assert.equal(boot.status, 200);
        const restored = await boot.json();
        assert.ok(restored.step > finished.step);
        const guest = await joinShow(stage, active, guestId);
        const other = await joinShow(stage, active);
        await expectSnapshot(guest, inactive, noHearts);
        await expectSnapshot(other, inactive, noHearts);
        await changePhase(active, 'start', restored);
        await expectSnapshot(guest, initial, noHearts);
        await expectSnapshot(other, initial, noHearts);

        guest.send('cycle-vote', { songId: second });
        const ranked = ranking([second, 1], [first, 0], [third, 0], [fourth, 0]);
        await expectSnapshot(guest, ranked, selection({ [second]: 1 }, 2, ack));
        assert.deepEqual(await other.next(), ranked);
        const playing = await advance(active, await (await artist(active)).json());
        const secondLive = liveRanking(second, 1, [first, 0], [third, 0], [fourth, 0]);
        await expectSnapshot(guest, secondLive, selection({ [second]: 1 }, 2));
        await expectSnapshot(other, secondLive, noHearts);
        other.send('cycle-vote', { songId: fourth });
        const otherVoted = liveRanking(second, 1, [fourth, 1], [first, 0], [third, 0]);
        await expectSnapshot(other, otherVoted, selection({ [fourth]: 1 }, 2, ack));
        assert.deepEqual(await guest.next(), otherVoted);

        assert.equal((await artist(active, reset(playing), '')).status, 401);
        assert.equal((await artist(active, reset(restored))).status, 409);
        const response = await artist(active, reset(playing));
        assert.equal(response.status, 200);
        const cleared = await response.json();
        await expectPublicPhase(active, 'stopped');
        assert.equal(cleared.currentSong, null);
        assert.deepEqual(cleared.nextSongs.map(({ id, votes }) => [id, votes]), [[first, 0], [second, 0], [third, 0]]);
        await expectSnapshot(guest, inactive, noHearts);
        await expectSnapshot(other, inactive, noHearts);
        assert.equal((await artist(active, request(playing, first))).status, 409);

        const restarted = await start(show, undefined, vars);
        const rejoined = await joinShow(stage, restarted, guestId);
        await expectSnapshot(rejoined, inactive, noHearts);
        await changePhase(restarted, 'start');
        await expectSnapshot(rejoined, initial, noHearts);
        rejoined.send('cycle-vote', { songId: second });
        await expectSnapshot(rejoined, ranked, selection({ [second]: 1 }, 2, ack));

        assert.equal((await artist(restarted, lifecycle(cleared, 'stop'))).status, 409);
        const replaying = await advance(restarted, await (await artist(restarted)).json());
        await expectSnapshot(rejoined, secondLive, selection({ [second]: 1 }, 2));
        rejoined.send('cycle-vote', { songId: fourth });
        await expectSnapshot(rejoined, otherVoted, selection({ [second]: 1, [fourth]: 1 }, 1, ack));
        assert.equal((await artist(restarted, lifecycle(replaying, 'stop'), '')).status, 401);
        const paused = await changePhase(restarted, 'stop', replaying);
        await expectPublicPhase(restarted, 'stopped');
        const pausedRanking = { ...otherVoted, phase: 'stopped' };
        const assigned = selection({ [second]: 1, [fourth]: 1 }, 1);
        assert.deepEqual(paused.currentSong, replaying.currentSong);
        await expectSnapshot(rejoined, pausedRanking, assigned);
        rejoined.send('cycle-vote', { songId: first });
        assert.deepEqual(await rejoined.next(), { ...assigned, ...ack, rejection: 'voting-stopped' });
        await expectSnapshot(await joinShow(stage, restarted, guestId), pausedRanking, assigned);

        const next = await advance(restarted, paused);
        const fourthLive = liveRanking(fourth, 1, [first, 0], [third, 0]);
        await expectSnapshot(rejoined, { ...fourthLive, phase: 'stopped' }, selection({ [fourth]: 1 }, 2));
        const resumed = await changePhase(restarted, 'start');
        await expectPublicPhase(restarted, 'active');
        assert.deepEqual(resumed.currentSong, next.currentSong);
        await expectSnapshot(rejoined, fourthLive, selection({ [fourth]: 1 }, 2));
        rejoined.send('cycle-vote', { songId: first });
        const updated = liveRanking(fourth, 1, [first, 1], [third, 0]);
        await expectSnapshot(rejoined, updated, selection({ [fourth]: 1, [first]: 1 }, 1, ack));
        const stopped = await changePhase(restarted, 'stop', resumed);
        await expectSnapshot(rejoined, { ...updated, phase: 'stopped' }, selection({ [fourth]: 1, [first]: 1 }, 1));
        const resetAgain = await changePhase(restarted, 'reset', stopped);
        await expectSnapshot(rejoined, inactive, noHearts);
        await changePhase(restarted, 'start', resetAgain);
        await expectSnapshot(rejoined, initial, noHearts);
    });
});
