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
    await copyFile(new URL('../worker/live.js', import.meta.url), join(root, 'worker', 'live.js'));
    await cp(new URL('../public/', import.meta.url), join(root, 'public'), { recursive: true });

    return async (show = demo) => {
        await worker?.stop();
        worker = undefined;
        await writeFile(join(root, 'show.json'), JSON.stringify(show));
        worker = await unstable_dev(join(root, 'worker', 'live.js'), {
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
    client.send('join', { guestId, revision: server.show.revision });
    return client;
}

function ranking(...songs) {
    return { type: 'ranking', ranking: songs.map(([id, votes]) => ({ id, votes })) };
}

function selection(songId) {
    return { type: 'selection', songId };
}

async function expectSnapshot(client, expectedRanking, songId) {
    assert.deepEqual(await client.next(), expectedRanking);
    assert.deepEqual(await client.next(), selection(songId));
}

const [first, second, third] = demo.songs.map(song => song.id);
const empty = ranking([first, 0], [second, 0], [third, 0]);

test('two guests receive the live ranking and only their own selection', { timeout: 30000 }, async t => {
    const start = await fixture(t);
    const server = await start();
    assert.match(await (await fetch(server.origin)).text(), /<a href="live\.html">XasPar LIVE<\/a>/);
    assert.match(await (await fetch(`${server.origin}/live.html`)).text(), /<h1>XasPar LIVE<\/h1>/);
    for (const path of ['/live.js', '/script.js', '/styles.css', '/img/logo.xaspar.png', '/img/qr-code.xaspar.png',
        '/datenschutz.html', '/impressum.html', '/print.html']) {
        assert.equal((await fetch(`${server.origin}${path}`)).status, 200, path);
    }
    assert.equal((await fetch(`${server.origin}/worker/live.js`)).status, 404);
    assert.equal((await fetch(`${server.origin}/show.json`)).status, 404);
    const guestId = randomUUID();
    const alice = await joinShow(t, server, guestId);
    const bob = await joinShow(t, server);
    await expectSnapshot(alice, empty, null);
    await expectSnapshot(bob, empty, null);

    alice.send('vote', { songId: second });
    const secondLeads = ranking([second, 1], [first, 0], [third, 0]);
    await expectSnapshot(alice, secondLeads, second);
    assert.deepEqual(await bob.next(), secondLeads);
    bob.ping();
    assert.equal(await bob.next(), 'pong');

    bob.send('vote', { songId: first });
    const tied = ranking([first, 1], [second, 1], [third, 0]);
    await expectSnapshot(bob, tied, first);
    assert.deepEqual(await alice.next(), tied);

    const reloadedAlice = await joinShow(t, server, guestId);
    await expectSnapshot(reloadedAlice, tied, second);
    reloadedAlice.send('vote', { songId: first });
    const firstLeads = ranking([first, 2], [second, 0], [third, 0]);
    await expectSnapshot(reloadedAlice, firstLeads, first);
    await expectSnapshot(alice, firstLeads, first);
    assert.deepEqual(await bob.next(), firstLeads);

    alice.send('vote', { songId: null });
    const removed = ranking([first, 1], [second, 0], [third, 0]);
    await expectSnapshot(alice, removed, null);
    await expectSnapshot(reloadedAlice, removed, null);
    assert.deepEqual(await bob.next(), removed);

    const closed = alice.closed();
    alice.send('vote', { songId: 'not-in-show' });
    assert.equal((await closed)[0].code, 1008);
    await expectSnapshot(await joinShow(t, server, guestId), removed, null);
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
        await expectSnapshot(client, empty, null);
        client.send('vote', { songId: third });
        await expectSnapshot(client, voted, third);
    });

    await t.test('reject an outdated page and preserve votes for the same show ID', async stage => {
        const server = await start({ ...demo, name: `${demo.name} (aktualisiert)` });
        assert.notEqual(server.show.revision, oldRevision);
        const staleClient = await openClient(stage, server.origin);
        const closed = staleClient.closed();
        staleClient.send('join', { guestId, revision: oldRevision });
        assert.equal((await closed)[0].code, 4001);
        await expectSnapshot(await joinShow(stage, server, guestId), voted, third);
    });

    await t.test('the same guest has no vote in the new show', async stage => {
        const server = await start({ ...demo, id: `${demo.id}-next` });
        await expectSnapshot(await joinShow(stage, server, guestId), empty, null);
    });
});
