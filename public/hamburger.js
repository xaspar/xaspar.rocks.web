const button = document.getElementById('hamburgerBtn');
const nav = document.getElementById('hamburgerNav');
const overlay = document.getElementById('hamburgerOverlay');

function setOpen(open) {
    button.classList.toggle('open', open);
    nav.classList.toggle('open', open);
    overlay.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
    nav.setAttribute('aria-hidden', String(!open));
    nav.inert = !open;
}

function closeMenu() {
    button.focus({ preventScroll: true });
    setOpen(false);
}

button.addEventListener('click', () => {
    if (nav.inert) setOpen(true);
    else closeMenu();
});
overlay.addEventListener('click', closeMenu);
nav.querySelectorAll('a').forEach(link => link.addEventListener('click', closeMenu));
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !nav.inert) closeMenu();
});
