const status = document.querySelector('#status');
const list = document.querySelector('#ranking');
const reload = document.querySelector('#reload');
const rows = new Map();
const guestKey = 'xaspar-live-guest';
let show;
let guestId;
let socket;
let selected = null;
let ready = false;
let pending = false;
let outdated = false;
let awaitingPong = false;
let retryDelay = 1000;

reload.addEventListener('click', () => location.reload());

function updateButtons() {
    for (const [id, { heart }] of rows) {
        heart.disabled = !ready || pending || outdated;
        heart.textContent = id === selected ? '♥' : '♡';
        heart.setAttribute('aria-pressed', String(id === selected));
    }
}

function addSong({ id, title }) {
    const row = document.createElement('li');
    const content = document.createElement('div');
    const label = document.createElement('span');
    const count = document.createElement('span');
    const heart = document.createElement('button');
    content.className = 'song';
    label.textContent = title;
    count.textContent = '0 Stimmen';
    heart.className = 'heart';
    heart.type = 'button';
    heart.setAttribute('aria-label', `Herz für ${title}`);
    heart.addEventListener('click', () => {
        if (!ready || pending || outdated || socket?.readyState !== WebSocket.OPEN) return;
        pending = true;
        socket.send(JSON.stringify({ type: 'vote', songId: selected === id ? null : id }));
        updateButtons();
    });
    content.append(label, count, heart);
    row.append(content);
    list.append(row);
    rows.set(id, { row, count, heart });
}

function renderRanking(ranking) {
    let position = list.firstElementChild;
    for (const { id, votes } of ranking) {
        const { row, count } = rows.get(id);
        count.textContent = `${votes} ${votes === 1 ? 'Stimme' : 'Stimmen'}`;
        if (row !== position) list.insertBefore(row, position);
        position = row.nextElementSibling;
    }
}

function showReloadNotice() {
    outdated = true;
    status.textContent = 'Die Show-Konfiguration wurde geändert. Bitte lade die Seite neu.';
    reload.hidden = false;
    updateButtons();
    socket?.close();
}

async function loadShow() {
    const response = await fetch('/api/live/show', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`Show-Konfiguration: HTTP ${response.status}`);
    return response.json();
}

function retry() {
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
}

async function connect() {
    if (outdated) return;
    if (!show) {
        try {
            show = await loadShow();
        } catch (error) {
            console.warn('Show konnte nicht geladen werden:', error);
            status.textContent = 'Show nicht erreichbar. Erneuter Verbindungsversuch …';
            retry();
            return;
        }
        document.querySelector('#show-name').textContent = show.name;
        show.songs.forEach(addSong);
        updateButtons();
    }

    const url = new URL('/api/live/socket', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url);
    socket = connection;
    awaitingPong = false;
    const joinTimeout = setTimeout(() => connection.close(), 10000);
    connection.addEventListener('open', () => {
        connection.send(JSON.stringify({ type: 'join', guestId, revision: show.revision }));
    });
    connection.addEventListener('message', ({ data }) => {
        if (outdated) return;
        if (data === 'pong') {
            awaitingPong = false;
            return;
        }
        const message = JSON.parse(data);
        if (message.type === 'ranking') renderRanking(message.ranking);
        if (message.type === 'selection') {
            clearTimeout(joinTimeout);
            selected = message.songId;
            ready = true;
            pending = false;
            retryDelay = 1000;
            status.textContent = 'Live verbunden';
            updateButtons();
        }
    });
    connection.addEventListener('close', ({ code }) => {
        clearTimeout(joinTimeout);
        socket = null;
        if (code === 4001) showReloadNotice();
        if (outdated) return;
        ready = false;
        status.textContent = 'Verbindung unterbrochen. Neuer Verbindungsversuch …';
        updateButtons();
        retry();
    });
}

try {
    guestId = localStorage.getItem(guestKey);
    if (!guestId) {
        const newGuestId = crypto.randomUUID();
        localStorage.setItem(guestKey, newGuestId);
        guestId = newGuestId;
    }
} catch (error) {
    console.warn('Gastkennung konnte nicht gespeichert werden:', error);
    status.textContent = 'Voting nicht verfügbar: Der Browser muss lokalen Speicher erlauben.';
}

if (guestId) {
    connect();
    // A socket may still be connected to the previous show after a deploy.
    setInterval(async () => {
        if (!show || outdated) return;
        if (socket?.readyState === WebSocket.OPEN) {
            if (awaitingPong) socket.close();
            else {
                awaitingPong = true;
                socket.send('ping');
            }
        }
        try {
            if ((await loadShow()).revision !== show.revision) showReloadNotice();
        } catch (error) {
            console.warn('Show-Konfiguration konnte nicht erneut geprüft werden:', error);
        }
    }, 30000);
}
