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

    return async (show = demo, legacySource) => {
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
    client.send('join', { guestId, protocol: 5, revision: server.show.revision });
    return client;
}

function ranking(...songs) {
    return { type: 'ranking', ranking: songs.map(([id, votes]) => ({ id, votes })) };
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

test('two guests receive the live ranking and only their own selection', { timeout: 30000 }, async t => {
    const start = await fixture(t);
    const server = await start();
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
        const server = await start();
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
        staleClient.send('join', { guestId, protocol: 5, revision: oldRevision });
        assert.equal((await closed)[0].code, 4001);
        await expectSnapshot(await joinShow(stage, server, guestId), voted, selection({ [third]: 1 }, 2));
    });

    await t.test('the same guest has no vote in the new show', async stage => {
        const server = await start({ ...demo, id: `${demo.id}-next` });
        await expectSnapshot(await joinShow(stage, server, guestId), empty, noHearts);
    });
});

test('a legacy vote becomes one heart and the legacy client is asked to reload', { timeout: 30000 }, async t => {
    const start = await fixture(t);
    const guestId = randomUUID();
    const legacy = await start(demo, `
        import { DurableObject } from 'cloudflare:workers';
        export class ShowVoting extends DurableObject {
            fetch() {
                const sql = this.ctx.storage.sql;
                sql.exec('CREATE TABLE votes (guest_id TEXT PRIMARY KEY, song_id TEXT NOT NULL)');
                sql.exec('INSERT INTO votes VALUES (?, ?)', ${JSON.stringify(guestId)}, ${JSON.stringify(first)});
                return Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
            }
        }
        export default {
            fetch(request, env) { return env.VOTES.getByName(${JSON.stringify(demo.id)}).fetch(request); }
        };
    `);
    assert.equal(legacy.show.protocol, undefined);
    const server = await start();
    const stale = await openClient(t, server.origin);
    const closed = stale.closed();
    stale.send('join', { guestId, revision: server.show.revision });
    assert.equal((await closed)[0].code, 4001);
    const previous = await openClient(t, server.origin);
    const previousClosed = previous.closed();
    previous.send('join', { guestId, protocol: 4, revision: server.show.revision });
    assert.equal((await previousClosed)[0].code, 4001);
    const client = await joinShow(t, server, guestId);
    await expectSnapshot(client, ranking([first, 1], [second, 0], [third, 0]), selection({ [first]: 1 }, 2));
    client.send('cycle-vote', { songId: first });
    await expectSnapshot(client, ranking([first, 2], [second, 0], [third, 0]), selection({ [first]: 2 }, 1, ack));
});
