# XasPar LIVE

Cloudflare Workers liefert die statische Website aus [`public/`](./public/) aus. Die öffentlichen URLs enthalten kein `/public/`: `/live.html` öffnet das Song-Voting (Wrangler leitet auf `/live` um). Worker-Code, Show-Konfiguration und Tests bleiben außerhalb des öffentlichen Verzeichnisses. Die Live-API läuft im selben Worker. Wrangler bündelt den Worker; es gibt keinen separaten Frontend-Build.

## Show konfigurieren

Bearbeite [`show.json`](./show.json):

- `id`: Für jede neue Show eine **neue, eindeutige ID** vergeben, z. B. `staufen-2027-05-14`. Eine bereits verwendete ID behält ihre Stimmen.
- `name`: Anzeigename der Show.
- `songs`: Mindestens ein Song mit je einer eindeutigen, stabilen `id` und einem `title`. IDs bestehen aus Kleinbuchstaben, Ziffern und Bindestrichen, beginnen alphanumerisch und sind maximal 64 Zeichen lang. Bei Gleichstand zählt die Reihenfolge im Array.

Frontend und Backend beziehen die Konfiguration aus derselben Datei. Nach einem Deployment mit geänderter Konfiguration erkennen geöffnete Seiten die Änderung beim Wiederverbinden oder bei der regelmäßigen Prüfung (bei aktiver Seite etwa alle 30 Sekunden) und bitten um einen Reload. Änderungen an Titeln oder Reihenfolge setzen Stimmen nicht zurück. Entfernte Songs werden nicht mehr angezeigt; ihre alten Stimmen bleiben gespeichert, solange die Show-ID dieselbe bleibt.

## Lokal testen

Voraussetzung: Node.js 24 empfohlen (Wrangler benötigt mindestens 22.12) und npm.

```sh
npm ci
npm run build
npm test
npm run dev
```

`npm run build` bündelt den Worker als Dry-Run, ohne etwas zu deployen. Öffne anschließend <http://localhost:8787/live.html> in zwei unterschiedlichen Browserprofilen, z. B. normal und privat. Vergib in einem Profil ein Herz, wechsle den Song und tippe erneut, um die Stimme zurückzunehmen. Beide Profile sehen das Ranking, aber nur das abstimmende Profil sieht sein gefülltes Herz. Nach einem Reload bleibt die eigene Auswahl erhalten. Zwei normale Tabs desselben Profils teilen sich absichtlich eine Gastkennung.

Der lokale Worker speichert Votes standardmäßig unter `.wrangler/state`. `npm test` startet eigene lokale Worker mit temporärem SQLite-Speicher, unabhängig von deiner Demo-Show oder deinen lokalen Teststimmen.

## Über GitHub deployen

Prüfe für den bestehenden Worker `xaspar-rocks-web` unter **Workers & Pages → Worker → Settings → Build**:

1. Das GitHub-Repository bleibt verbunden, Root-Verzeichnis ist der Repository-Root und der Produktionsbranch ist `main`.
2. Der **Build command** kann leer bleiben. **Deploy command**: `npx wrangler deploy`. Falls die Build-Umgebung eine ältere Node-Version verwendet, setze die Build-Variable `NODE_VERSION` auf `24.13.0`.
3. Aktiviere **Preview Builds** für die gewünschten Branches und nutze **Preview command** `npx wrangler preview`. Verwende nicht `wrangler versions upload` als Ersatz: Version-URLs isolieren keine Branch-Ressourcen.

Push zuerst auf einen Testbranch und öffne `/live.html` auf der Preview-URL, um das Voting mit zwei Profilen zu prüfen. Nach dem Merge nach `main` deployed Cloudflare die Produktionsseite. Die SQLite-Migration und das `VOTES`-Binding stehen in [`wrangler.jsonc`](./wrangler.jsonc). Cloudflare erstellt den Namespace automatisch; für jeden [Workers Preview](https://developers.cloudflare.com/workers/previews/resources/#durable-objects) gibt es einen eigenen Namespace und Speicher, getrennt von Produktion. Es sind keine manuelle Datenbank und keine zusätzlichen Secrets erforderlich.

## Grenzen der Gastkennung

Die Regel lautet **eine Stimme pro Gastkennung und Show**, nicht pro Person. Die zufällige Kennung liegt im Browser in `localStorage` und wird an den Worker gesendet, um die eigene Auswahl wiederzufinden. Andere Gäste bekommen nur Gesamtzahlen. Andere Browserprofile oder Geräte, gelöschte Browserdaten und gezielt erzeugte Kennungen können zusätzliche Stimmen ermöglichen. Ohne lokalen Speicher ist Voting nicht verfügbar. Es gibt in dieser Version keinen Login und keinen Manipulationsschutz.

## Ausgeführte Prüfungen

- `npm run build`: erfolgreich, inklusive SQLite-Durable-Object-Binding im Wrangler-Dry-Run.
- `npm test`: 5 Prüfungen inklusive Teiltests erfolgreich. Zwei WebSocket-Clients prüften Vergabe, Rangfolge und Gleichstand, private Auswahl, Wechsel, Rücknahme, ungültige Song-ID und Wiederbeitritt. Ein lokaler Worker-Neustart mit geänderter Konfiguration prüfte den Reload-Code, den Erhalt der Stimmen unter derselben Show-ID und die Trennung unter einer neuen ID.
- Lokaler Browser-Smoke-Test bei 360 px: Voting, Ranking, Reload und Entfernen der Stimme; nach erzwungenem Verbindungsabbruch Wiederverbindung mit Ranking und eigener Auswahl; Reload-Hinweis und gesperrte Herzen bei simulierter Konfigurationsänderung. Die statische Startseite und die Live-Seite waren weiterhin erreichbar.
- Offen: Smoke-Test auf einer echten Cloudflare-Preview und in Produktion, inklusive Prüfung der Namespace-Trennung im Cloudflare-Konto. Es wurde nichts deployt.
