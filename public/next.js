const login = document.querySelector('#login');
const passwordInput = document.querySelector('#password');
const loginButton = login.querySelector('button');
const requestError = document.querySelector('#request-error');
const dashboard = document.querySelector('#dashboard');
const currentTitle = document.querySelector('#current-title');
const nowLiveTitle = document.querySelector('.now-live-title');
const nowLiveArtist = document.querySelector('.now-live-artist');
const nowLiveVotes = document.querySelector('.now-live-votes');
const heartIcon = nowLiveVotes.querySelector('.heart-icon');
const rankingStatus = document.querySelector('#ranking-status');
const list = document.querySelector('#next-songs');
const entry = document.querySelector('#ranking-entry');
const emptyRanking = document.querySelector('#empty-ranking');
const advance = document.querySelector('#advance');
const showAction = document.querySelector('#show-action');
const reset = document.querySelector('#reset');
const resetDialog = document.querySelector('#reset-dialog');
let password = '';
let state;
let busy = false;
let polling;
let mutating = false;
let resetTarget;

function updateActions() {
    reset.disabled = mutating || !state;
    advance.disabled = reset.disabled || advance.hidden;
    showAction.disabled = reset.disabled;
}

function render(nextState) {
    const changed = JSON.stringify(nextState) !== JSON.stringify(state);
    state = nextState;
    if (!changed) return;
    nowLiveTitle.textContent = state.currentSong?.title ?? 'Noch kein Song live';
    const active = state.phase === 'active';
    nowLiveArtist.textContent = state.currentSong?.artist ?? '';
    const votes = state.currentSong?.votes;
    nowLiveVotes.hidden = votes === undefined;
    nowLiveVotes.dataset.hearts = Math.min(votes ?? 0, 3);
    nowLiveVotes.querySelector('.vote-number').textContent = votes ?? '';
    nowLiveVotes.querySelector('.vote-unit').textContent = votes === 1 ? ' Herz' : ' Herzen';
    list.replaceChildren(...state.nextSongs.map(({ title, artist, votes }, index) => {
        const row = entry.content.firstElementChild.cloneNode(true);
        row.querySelector('.rank').textContent = String(index + 1).padStart(2, '0');
        row.querySelector('.song-title').textContent = title;
        if (artist) {
            const label = row.querySelector('.song-artist');
            label.textContent = artist;
            label.hidden = false;
        }
        row.querySelector('.vote-number').textContent = votes;
        row.querySelector('.vote-unit').textContent = votes === 1 ? ' Herz' : ' Herzen';
        row.dataset.hearts = Math.min(votes, 3);
        row.querySelector('.ranking-heart').append(heartIcon.cloneNode(true));
        return row;
    }));
    emptyRanking.hidden = state.nextSongs.length > 0;
    advance.hidden = !state.nextSongs.length && !state.currentSong;
    advance.textContent = state.nextSongs.length ? 'Next Song' : 'Song beenden';
    showAction.textContent = active ? 'Stop Voting' : 'Start Voting';
    showAction.toggleAttribute('data-voting-active', active);
}

function focusAction() {
    (!advance.disabled ? advance : !showAction.disabled ? showAction : currentTitle).focus();
}

async function request(action) {
    if (busy) return;
    busy = true;
    loginButton.disabled = true;
    const signingIn = !login.hidden;
    const resetting = action?.action === 'reset';
    try {
        const response = await fetch('/api/live/artist', {
            method: action ? 'POST' : 'GET',
            headers: {
                Authorization: `Bearer ${password}`,
                ...(action && { 'Content-Type': 'application/json' }),
            },
            body: action && JSON.stringify(action),
            cache: 'no-store',
            signal: AbortSignal.timeout(8000),
        });
        if (response.status === 401 || response.status === 503) {
            password = '';
            state = undefined;
            dashboard.hidden = true;
            login.hidden = false;
            if (resetDialog.open) resetDialog.close();
            requestError.textContent = response.status === 401 ? 'Künstler-Passwort ungültig.' : 'Kein Künstler-Passwort eingerichtet.';
            if (!signingIn) passwordInput.focus();
            return;
        }
        if (!response.ok && response.status !== 409) throw new Error(`HTTP ${response.status}`);
        const wasOffline = !state;
        render(await response.json());
        login.hidden = true;
        dashboard.hidden = false;
        rankingStatus.dataset.state = 'live';
        rankingStatus.textContent = 'Online';
        if (response.status === 409) {
            requestError.textContent = 'Die Show oder das Ranking hat sich geändert. Bitte prüfe den aktuellen Stand.';
        } else if (action || wasOffline) {
            requestError.textContent = '';
        }
    } catch (error) {
        console.warn('Künstleransicht: Anfrage fehlgeschlagen:', error);
        state = undefined;
        rankingStatus.dataset.state = 'offline';
        rankingStatus.textContent = 'Offline';
        if (resetting) {
            requestError.textContent = 'Reset nicht bestätigt. Der aktuelle Stand wird neu geladen.';
        } else {
            requestError.textContent = action
                ? 'Aktion nicht bestätigt. Der aktuelle Stand wird neu geladen.'
                : 'Verbindung fehlgeschlagen. Neuer Versuch folgt.';
        }
    } finally {
        busy = false;
        loginButton.disabled = false;
        updateActions();
    }
    if (state && signingIn) focusAction();
}

login.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    if (!/^[\x21-\x7e]+$/.test(passwordInput.value)) {
        requestError.textContent = 'Das Künstler-Passwort darf nur ASCII-Zeichen ohne Leerzeichen enthalten.';
        return;
    }
    password = passwordInput.value;
    passwordInput.value = '';
    request();
});

async function mutate(action) {
    mutating = true;
    updateActions();
    try {
        await polling;
        if (state) await request(action);
    } finally {
        mutating = false;
        updateActions();
    }
    if (state && action.action !== 'reset') {
        if (action.action === 'start' || action.action === 'stop') showAction.focus();
        else focusAction();
    }
}

advance.addEventListener('click', () => {
    if (!state || advance.disabled) return;
    const { revision, step, nextSongs } = state;
    mutate({ revision, step, nextSongId: nextSongs[0]?.id ?? null });
});

showAction.addEventListener('click', () => {
    if (!state || showAction.disabled) return;
    const { revision, step, phase } = state;
    mutate({ action: phase === 'active' ? 'stop' : 'start', revision, step });
});

reset.addEventListener('click', () => {
    if (!state || reset.disabled) return;
    const { revision, step } = state;
    resetTarget = { action: 'reset', revision, step };
    resetDialog.returnValue = '';
    resetDialog.showModal();
});

resetDialog.addEventListener('close', async () => {
    const target = resetTarget;
    resetTarget = undefined;
    if (resetDialog.returnValue !== 'yes' || !target || reset.disabled) return;
    await mutate(target);
    if (!reset.disabled) reset.focus();
});

setInterval(async () => {
    if (!password || busy || mutating) return;
    polling = request();
    await polling;
    polling = undefined;
}, 2000);
