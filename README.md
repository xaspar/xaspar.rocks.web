# XasPar LIVE

Cloudflare Workers liefert die statische Website aus [`public/`](./public/) aus. Die öffentlichen URLs enthalten kein `/public/`: `/live.html` öffnet das Song-Voting (Wrangler leitet auf `/live` um). Worker-Code, Show-Konfiguration und Tests bleiben außerhalb des öffentlichen Verzeichnisses. Die Live-API läuft im selben Worker. Wrangler bündelt den Worker; es gibt keinen separaten Frontend-Build.

Über das Hamburger-Menü der Voting-Seite gelangst du zu den Abschnitten der Startseite.
Während das Voting aktiv ist, erscheint auf der Startseite direkt unter dem XasPar-Logo der Link **Jetzt live abstimmen** mit blau-violetten Lichtstrahlen und einer animierten Live-Wave. Ist im System weniger Bewegung eingestellt, bleibt die Welle statisch. Die sichtbare Startseite prüft den Voting-Status beim Öffnen und danach alle fünf Sekunden; bei Stop oder Reset verschwindet der Link bei der nächsten Prüfung.

## Show konfigurieren

Bearbeite [`show.json`](./show.json):

- `id`: Für jede neue Show eine **neue, eindeutige ID** vergeben, z. B. `staufen-2027-05-14`. Eine bereits verwendete ID behält ihre Stimmen.
- `name`: Name der Show in der Live-API; die Voting-Seite zeigt stattdessen „Ihr bestimmt den nächsten Song“.
- `songs`: Mindestens ein Song mit je einer eindeutigen, stabilen `id` und einem `title`. Ein optionaler `artist` wird im Live-Ranking unter dem Titel angezeigt. IDs bestehen aus Kleinbuchstaben, Ziffern und Bindestrichen, beginnen alphanumerisch und sind maximal 64 Zeichen lang. Bei Gleichstand zählt die Reihenfolge im Array.
- `genre`: Optionales Genre pro Song. Auf der öffentlichen Voting-Seite erscheint es als kompaktes Label im Ranking und bei „Jetzt Live“.

Frontend und Backend beziehen die Konfiguration aus derselben Datei. Nach einem Deployment mit geänderter Konfiguration erkennen geöffnete Seiten die Änderung beim Wiederverbinden oder bei der regelmäßigen Prüfung (bei aktiver Seite etwa alle 30 Sekunden) und bitten um einen Reload. Änderungen an Titeln oder Reihenfolge setzen Herzen nicht zurück. Wird ein Song entfernt, werden seine Herzen gelöscht und für die betroffenen Gäste wieder frei.

## Künstleransicht während der Show

Öffne `/next.html` direkt im Browser (lokal beispielsweise `http://localhost:8787/next.html`). Die Seite ist auf der Website nicht verlinkt. Als Künstler meldest du dich mit dem Passwort aus dem Worker-Secret `ARTIST_PASSWORD` an. Verwende ein langes, zufällig erzeugtes Passwort mit druckbaren ASCII-Zeichen ohne Leerzeichen (maximal 128 Zeichen). Hinterlege es für Produktion und bei Bedarf für die Vorschau als Secret im Cloudflare-Worker, nie in der Show-Konfiguration. Lokal kannst du `ARTIST_PASSWORD=<lokales-testpasswort>` in der ignorierten `.dev.vars` setzen und Wrangler neu starten.

Die Ansicht zeigt die drei führenden Songs im gleichen Layout wie die öffentliche Live-Seite. **Start Voting** und **Stop Voting** unter dem Ranking schalten die Stimmabgabe ein oder aus. Der laufende Song, Stimmen und Fortschritt bleiben dabei erhalten. Bei gestopptem Voting zeigt die Publikumsseite den Hinweis „Voting noch nicht aktiviert“ und graut „Deine Herzen“ aus. **Next Song** übernimmt unabhängig vom Voting den ersten Platz in „Jetzt Live“ und entfernt ihn aus dem Ranking. Die Herzen des laufenden Songs werden beim Songwechsel wieder frei. Beim letzten Song gibt **Song beenden** dessen Herzen frei und leert „Jetzt Live“.

In „Jetzt Live“ und im Live-Ranking der Künstleransicht ist das Herz bei 0 Stimmen leer, bei 1 oder 2 teilweise und ab 3 ganz gefüllt. Die Zahl daneben zeigt weiterhin alle vergebenen Herzen.

Beim Scrollen bleibt auf der Publikumsseite bei aktivem Voting „Ihr bestimmt den nächsten Song“ zusammen mit „Deine Herzen“ sichtbar. „Jetzt Live“ scrollt in beiden Zuständen mit der Seite.

**Reset Show** setzt die aktuelle Show nach Bestätigung zurück: „Jetzt Live“ wird geleert, alle Stimmen werden gelöscht und das Ranking beginnt wieder in der Reihenfolge aus [`show.json`](./show.json). Alle Gäste erhalten ihre drei Herzen zurück. Das Voting bleibt bis zum nächsten Start gesperrt. Die Konfigurationsdatei selbst bleibt unverändert.

## Lokal testen

Voraussetzung: Node.js 24 empfohlen (Wrangler benötigt mindestens 22.12) und npm.

```sh
npm ci
npm run build
npm test
npm run dev
```

`npm run build` bündelt den Worker als Dry-Run, ohne etwas zu deployen. Öffne anschließend <http://localhost:8787/live.html> in zwei unterschiedlichen Browserprofilen, z. B. normal und privat. Klicke in einem Profil dreimal auf das Herz desselben Songs. Es füllt sich mit jedem Klick und ist beim dritten ganz ausgefüllt. Der vierte Klick setzt deine Herzen für diesen Song auf null. Verteile danach die Herzen auf zwei Songs und prüfe, dass ein weiterer Klick bei ausgeschöpftem Budget nur deine Herzen für den angeklickten Song zurücknimmt. Beide Profile sehen das Ranking, aber nur das abstimmende Profil sieht die eigene Verteilung und die noch freien Herzen. Nach einem Reload bleibt die Auswahl erhalten. Zwei normale Tabs desselben Profils teilen sich absichtlich eine Gastkennung und dasselbe Budget.

Der lokale Worker speichert Votes standardmäßig unter `.wrangler/state`. `npm test` startet eigene lokale Worker mit temporärem SQLite-Speicher, unabhängig von deiner Demo-Show oder deinen lokalen Teststimmen.

## Über GitHub deployen

Prüfe für den bestehenden Worker `xaspar-rocks-web` unter **Workers & Pages → Worker → Settings → Build**:

1. Das GitHub-Repository bleibt verbunden, Root-Verzeichnis ist der Repository-Root und der Produktionsbranch ist `main`.
2. Der **Build command** kann leer bleiben. **Deploy command**: `npx wrangler deploy`. Falls die Build-Umgebung eine ältere Node-Version verwendet, setze die Build-Variable `NODE_VERSION` auf `24.13.0`.
3. Aktiviere **Preview Builds** für die gewünschten Branches und nutze **Preview command** `npx wrangler preview`. Verwende nicht `wrangler versions upload` als Ersatz: Version-URLs isolieren keine Branch-Ressourcen.

Push zuerst auf einen Testbranch und öffne `/live.html` auf der Preview-URL, um das Voting mit zwei Profilen zu prüfen. Nach dem Merge nach `main` deployed Cloudflare die Produktionsseite. Die SQLite-Migration und das `VOTES`-Binding stehen in [`wrangler.jsonc`](./wrangler.jsonc). Cloudflare erstellt den Namespace automatisch; für jeden [Workers Preview](https://developers.cloudflare.com/workers/previews/resources/#durable-objects) gibt es einen eigenen Namespace und Speicher, getrennt von Produktion. Es sind keine manuelle Datenbank und keine zusätzlichen Secrets erforderlich.

## Grenzen der Gastkennung

Die Regel lautet **bis zu drei Herzen pro Gastkennung und Show**, nicht pro Person. Alle drei Herzen dürfen an denselben Song gehen. Stimmen aus der früheren Ein-Herz-Version werden beim ersten Zugriff auf die Show automatisch zu je einem vergebenen Herz. Die zufällige Kennung liegt im Browser in `localStorage` und wird an den Worker gesendet, um die eigene Auswahl wiederzufinden. Andere Gäste bekommen nur Gesamtzahlen. Andere Browserprofile oder Geräte, gelöschte Browserdaten und gezielt erzeugte Kennungen können zusätzliche Herzen ermöglichen. Ohne lokalen Speicher ist Voting nicht verfügbar. Es gibt in dieser Version keinen Login und keinen Manipulationsschutz.

## Ausgeführte Prüfungen

- `npm run build`: erfolgreich, inklusive SQLite-Durable-Object-Binding im Wrangler-Dry-Run.
- `npm test`: 6 Prüfungen inklusive Teiltests erfolgreich. WebSocket-Clients prüften mehrere Herzen pro Song, das atomare Limit bei parallelen Anfragen, Rücknahme und Umverteilung, Live-Ranking, private Auswahl und Wiederbeitritt. Lokale Worker-Neustarts prüften die Migration einer alten Stimme, den Reload-Code und die Trennung verschiedener Show-IDs.
- Lokaler Browser-Smoke-Test bei 360 px: drei Herzen für denselben Song, erhaltene Auswahl nach Reload, Rücknahme und Umverteilung.
- Offen: Smoke-Test auf einer echten Cloudflare-Preview und in Produktion, inklusive Prüfung der Namespace-Trennung im Cloudflare-Konto. Es wurde nichts deployt.
