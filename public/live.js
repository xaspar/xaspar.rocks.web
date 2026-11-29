const status = document.querySelector('#status');
const budget = document.querySelector('#budget');
const feedback = document.querySelector('#feedback');
const list = document.querySelector('#ranking');
const reload = document.querySelector('#reload');
const rows = new Map();
const guestKey = 'xaspar-live-guest';
const protocol = 2;
let show;
let guestId;
let socket;
let hearts = {};
let remaining = 0;
let ready = false;
let pending = false;
let outdated = false;
let awaitingPong = false;
let retryDelay = 1000;

reload.addEventListener('click', () => location.reload());

function updateButtons() {
    const disabled = !ready || pending || outdated;
    for (const [id, { add, remove, own }] of rows) {
        const amount = Object.hasOwn(hearts, id) ? hearts[id] : 0;
        add.disabled = disabled || remaining === 0;
        remove.disabled = disabled || amount === 0;
        own.textContent = `Du: ${amount} ${amount === 1 ? 'Herz' : 'Herzen'}`;
    }
    if (ready) budget.textContent = `Noch ${remaining} von ${show.heartLimit} Herzen frei`;
}

function adjustHeart(id, delta) {
    if (!ready || pending || outdated || socket?.readyState !== WebSocket.OPEN) return;
    pending = true;
    feedback.hidden = true;
    socket.send(JSON.stringify({ type: 'vote', songId: id, delta }));
    updateButtons();
}

function addSong({ id, title }) {
    const row = document.createElement('li');
    const content = document.createElement('div');
    const label = document.createElement('span');
    const count = document.createElement('span');
    const controls = document.createElement('div');
    const add = document.createElement('button');
    const remove = document.createElement('button');
    const own = document.createElement('span');
    content.className = 'song';
    controls.className = 'heart-controls';
    label.textContent = title;
    count.textContent = '0 Herzen';
    add.type = remove.type = 'button';
    add.textContent = '+ ♥';
    remove.textContent = '−';
    add.setAttribute('aria-label', `Herz für ${title} vergeben`);
    remove.setAttribute('aria-label', `Herz für ${title} zurücknehmen`);
    add.addEventListener('click', () => adjustHeart(id, 1));
    remove.addEventListener('click', () => adjustHeart(id, -1));
    controls.append(add, remove, own);
    content.append(label, count, controls);
    row.append(content);
    list.append(row);
    rows.set(id, { row, count, add, remove, own });
}

function renderRanking(ranking) {
    let position = list.firstElementChild;
    for (const { id, votes } of ranking) {
        const { row, count } = rows.get(id);
        count.textContent = `${votes} ${votes === 1 ? 'Herz' : 'Herzen'}`;
        if (row !== position) list.insertBefore(row, position);
        position = row.nextElementSibling;
    }
}

function showReloadNotice() {
    outdated = true;
    status.textContent = 'Die Show oder das Voting wurde aktualisiert. Bitte lade die Seite neu.';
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
        if (show.protocol !== protocol) {
            showReloadNotice();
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
        connection.send(JSON.stringify({ type: 'join', guestId, protocol, revision: show.revision }));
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
            ({ hearts, remaining } = message);
            if (!ready || message.acknowledged) pending = false;
            ready = true;
            if (message.rejection) {
                feedback.textContent = message.rejection === 'limit'
                    ? 'Du hast bereits alle drei Herzen vergeben.'
                    : 'Für diesen Song hast du kein Herz zum Zurücknehmen.';
                feedback.hidden = false;
            }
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
