const status = document.querySelector('#status');
const statusDetail = document.querySelector('#status-detail');
const budget = document.querySelector('#budget');
const budgetHearts = document.querySelector('#budget-hearts');
const budgetCount = document.querySelector('#budget-count');
const votingNotice = document.querySelector('#voting-notice');
const main = document.querySelector('main');
const feedback = document.querySelector('#feedback');
const list = document.querySelector('#ranking');
const rankingTitle = document.querySelector('#ranking-title');
const rankingEmpty = document.querySelector('#ranking-empty');
const nowLiveTitle = document.querySelector('.now-live-title');
const nowLiveArtist = document.querySelector('.now-live-artist');
const nowLiveGenre = document.querySelector('.now-live .song-genre');
const nowLiveVotes = document.querySelector('.now-live-votes');
const entry = document.querySelector('#ranking-entry');
const heartIcon = document.querySelector('#heart-icon').content.firstElementChild;
const reload = document.querySelector('#reload');
const rows = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const guestKey = 'xaspar-live-guest';
const protocol = 9;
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
let hasRanking = false;
let phase;
let feedbackTrigger;

reload.addEventListener('click', () => location.reload());
feedback.addEventListener('click', () => {
    feedback.hidden = true;
    (feedbackTrigger?.isConnected ? feedbackTrigger : rankingTitle).focus({ preventScroll: true });
});

function setConnectionStatus(state, label, detail = '') {
    if (status.dataset.state === state) return;
    status.dataset.state = state;
    status.textContent = label;
    statusDetail.textContent = detail;
    statusDetail.hidden = !detail;
}

function updateButtons() {
    const votingClosed = phase !== 'active';
    const disabled = votingClosed || !ready || pending || outdated;
    for (const [id, { title, heart }] of rows) {
        const amount = Object.hasOwn(hearts, id) ? hearts[id] : 0;
        const action = votingClosed ? 'Voting deaktiviert'
            : remaining > 0 || !ready ? 'Ein Herz vergeben'
            : amount > 0 ? 'Alle eigenen Herzen zurücknehmen' : 'Keine Herzen frei';
        heart.disabled = votingClosed;
        heart.setAttribute('aria-disabled', String(disabled));
        heart.setAttribute('aria-label', `${title}: ${action}. Du: ${amount} ${amount === 1 ? 'Herz' : 'Herzen'}.`);
        heart.dataset.hearts = amount;
    }
}

function renderBudget() {
    for (const [index, icon] of Array.from(budgetHearts.children).entries()) {
        icon.toggleAttribute('data-available', index < remaining);
    }
    const count = `${remaining} von ${show.heartLimit}`;
    if (budgetCount.textContent !== count) budgetCount.textContent = count;
    budget.hidden = false;
}

function cycleHeart(id) {
    if (phase !== 'active' || !ready || pending || outdated || socket?.readyState !== WebSocket.OPEN) return;
    pending = true;
    feedback.hidden = true;
    feedbackTrigger = rows.get(id).heart;
    socket.send(JSON.stringify({ type: 'cycle-vote', songId: id }));
    updateButtons();
}

function setSongDetail(label, value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (label.textContent !== text) label.textContent = text;
    label.toggleAttribute('hidden', !text);
}

function addSong({ id, title, artist, genre }, index) {
    const row = entry.content.firstElementChild.cloneNode(true);
    const rank = row.querySelector('.rank');
    const count = row.querySelector('.vote-number');
    const unit = row.querySelector('.vote-unit');
    const heart = row.querySelector('.heart-vote');
    heart.append(heartIcon.cloneNode(true));
    rank.textContent = String(index + 1).padStart(2, '0');
    row.querySelector('.song-title').textContent = title;
    setSongDetail(row.querySelector('.song-artist'), artist);
    setSongDetail(row.querySelector('.song-genre'), genre);
    heart.addEventListener('click', () => cycleHeart(id));
    list.append(row);
    rows.set(id, { row, rank, count, unit, heart, title });
}

function renderRanking(ranking) {
    const reordered = ranking.length !== list.children.length
        || ranking.some(({ id }, index) => rows.get(id).row !== list.children[index]);
    const before = new Map();
    if (reordered && hasRanking) {
        for (const row of list.children) {
            if (!reducedMotion.matches) before.set(row, row.getBoundingClientRect().top);
            row.getAnimations().find(animation => animation.id === 'ranking-reorder')?.cancel();
        }
    }

    const focused = document.activeElement;
    let position = list.firstElementChild;
    for (const [index, { id, votes }] of ranking.entries()) {
        const { row, rank, count, unit } = rows.get(id);
        rank.textContent = String(index + 1).padStart(2, '0');
        count.textContent = votes;
        unit.textContent = votes === 1 ? ' Herz' : ' Herzen';
        if (row !== position) list.insertBefore(row, position);
        position = row.nextElementSibling;
    }
    while (position) {
        const next = position.nextElementSibling;
        position.remove();
        before.delete(position);
        position = next;
    }
    rankingEmpty.hidden = ranking.length > 0;
    if (focused?.matches('.heart-vote') && document.activeElement !== focused) {
        (focused.isConnected ? focused : list.querySelector('.heart-vote') ?? rankingTitle).focus({ preventScroll: true });
    }

    // Animate from the previous on-screen positions, even if a move was still in progress.
    const moves = Array.from(before, ([row, top]) => [row, top - row.getBoundingClientRect().top]);
    for (const [row, offset] of moves) {
        if (offset) row.animate([
            { transform: `translateY(${offset}px)` },
            { transform: 'translateY(0)' },
        ], { id: 'ranking-reorder', duration: 300, easing: 'ease-out' });
    }
    hasRanking = true;
}

function renderCurrentSong(id, votes) {
    const song = show.songs.find(song => song.id === id);
    const title = song?.title ?? 'Noch kein Song live';
    if (nowLiveTitle.textContent !== title) nowLiveTitle.textContent = title;
    setSongDetail(nowLiveArtist, song?.artist);
    setSongDetail(nowLiveGenre, song?.genre);
    nowLiveVotes.hidden = votes === null;
    nowLiveVotes.dataset.hearts = Math.min(votes ?? 0, 3);
    nowLiveVotes.querySelector('.vote-number').textContent = votes ?? '';
    nowLiveVotes.querySelector('.vote-unit').textContent = votes === 1 ? ' Herz' : ' Herzen';
}

function showReloadNotice() {
    outdated = true;
    setConnectionStatus('outdated', 'Neuladen nötig', 'Die Show oder das Voting wurde aktualisiert.');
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
            setConnectionStatus('offline', 'Offline', 'Show nicht erreichbar. Erneuter Verbindungsversuch …');
            retry();
            return;
        }
        if (show.protocol !== protocol) {
            showReloadNotice();
            return;
        }
        for (let index = 0; index < show.heartLimit; index++) {
            budgetHearts.append(heartIcon.cloneNode(true));
        }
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
        if (message.type === 'ranking') {
            if (phase !== message.phase) {
                phase = message.phase;
                const votingStopped = phase === 'stopped';
                votingNotice.hidden = !votingStopped;
                main.dataset.votingPhase = phase;
                if (votingStopped) feedback.hidden = true;
                updateButtons();
            }
            renderCurrentSong(message.currentSongId, message.currentSongVotes);
            renderRanking(message.ranking);
        }
        if (message.type === 'selection') {
            clearTimeout(joinTimeout);
            ({ hearts, remaining } = message);
            renderBudget();
            if (!ready || message.acknowledged) pending = false;
            ready = true;
            if (phase === 'active' && message.rejection === 'limit') {
                feedback.hidden = false;
            } else if (remaining > 0) {
                feedback.hidden = true;
            }
            retryDelay = 1000;
            setConnectionStatus('live', 'Online');
            updateButtons();
        }
    });
    connection.addEventListener('close', ({ code }) => {
        clearTimeout(joinTimeout);
        socket = null;
        if (code === 4001) showReloadNotice();
        if (outdated) return;
        ready = false;
        setConnectionStatus('reconnecting', 'Verbindet erneut …', 'Die Verbindung wurde unterbrochen.');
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
    setConnectionStatus('unavailable', 'Voting nicht verfügbar', 'Der Browser muss lokalen Speicher erlauben.');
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
