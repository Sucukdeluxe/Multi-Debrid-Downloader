import type { AppLanguage } from "../shared/types";

const pairs = [
  ["Speicherpuffer für Entpacken (GB)", "Disk reserve for extraction (GB)"],
  ["Neue Downloads starten erst, wenn neben der Dateigröße noch so viel Platz frei bleibt. Entpacken und Tonspur-Bearbeitung dürfen diesen Puffer nutzen, damit fertige Pakete auch bei fast voller Platte weiterverarbeitet werden. 0 schaltet den Puffer ab.", "New downloads only start if this much space stays free in addition to the file size. Extraction and audio track processing may use this reserve so finished packages can still be processed when the disk is almost full. 0 turns the reserve off."],
  ["Downloads auf mehrere Pakete verteilen", "Spread downloads across multiple packages"],
  ["Gleichzeitige Downloads werden auf verschiedene Pakete in Queue-Reihenfolge verteilt. Real-Debrid liefert ein Paket meist von einem einzigen Server; verteilt kommen die Daten von mehreren Servern, und die Drosselung eines Servers bremst nur einen Teil. Einzelne Pakete werden dadurch später vollständig.", "Simultaneous downloads are spread across different packages in queue order. Real-Debrid usually serves a package from a single server; spread out, the data comes from several servers and throttling on one server slows only part of it. Individual packages are completed later as a result."],
  ["Leitet API-, Login- und Link-Anfragen über einen festen HTTP-Proxy. Downloads verwenden zusätzlich mehrere Proxys parallel. Bei aktivem Modus gibt es keinen direkten Rückfall über deine echte Verbindung.", "Routes API, login and link requests through one fixed HTTP proxy. Downloads additionally use several proxies in parallel. While this mode is active there is no direct fallback through your real connection."],
  ["Ist der feste API-Proxy nicht erreichbar oder ungültig, schlagen Netzwerkanfragen geschlossen fehl. Es wird nie ungefragt direkt verbunden.", "If the fixed API proxy is unreachable or invalid, network requests fail closed. The app never connects directly without being asked."],
  ["Proxy-Liste", "Proxy list"],
  ["Unterstützt unter anderem Benutzer:Passwort@Host:Port. Zugangsdaten werden nicht protokolliert.", "Supports formats such as user:password@host:port. Credentials are not logged."],
  ["Textdatei mit einem Proxy pro Zeile", "Text file with one proxy per line"],
  ["Datei wählen", "Choose file"],
  ["Fester API-Proxy (gültiger Listeneintrag)", "Fixed API proxy (valid list entry)"],
  ["Dieser 1-basierte Eintrag bleibt für API, Login und Link-Auflösung fest. Ist er offline, wird nicht automatisch ein anderer Proxy oder die direkte Verbindung verwendet.", "This 1-based entry stays fixed for API, login and link resolution. If it is offline, no other proxy and no direct connection is used automatically."],
  ["Proxy-Verbindungen insgesamt", "Total proxy connections"],
  ["Archiv nach Entpack-Fehler löschen nach (Minuten)", "Delete archive after extraction error after (minutes)"],
  ["Löscht die Archivteile eines fehlgeschlagenen Entpackvorgangs nach dieser Wartezeit vom Datenträger, sobald kein Teil desselben Archivs mehr lädt oder entpackt wird. Der Eintrag steht danach als „Entpack-Fehler - gelöscht“ in der Liste und verschwindet nach der Einstellung „Fertige Downloads aus der Liste“; erneutes Entpacken ist danach nicht mehr möglich. 0 schaltet das Löschen ab.", "Deletes the archive parts of a failed extraction from disk after this waiting time, once no part of the same archive is still downloading or extracting. The entry then shows as “Extraction error - deleted” and leaves the list according to the setting “Completed downloads in the list”; extracting it again is no longer possible afterwards. 0 turns deletion off."],
  ["Deutsche Spur per Sprach-Tag", "German track by language tag"],
  ["Log-Speicherort", "Log location"],
  ["Beim Wechsel werden vorhandene Log-Dateien übernommen. Zugangsdaten und App-Konfiguration bleiben in AppData.", "When switching, existing log files are moved over. Credentials and app configuration stay in AppData."],
  ["AppData (empfohlen)", "AppData (recommended)"],
  ["Log-Ordner", "Log folder"],
  ["Ordner öffnen", "Open folder"],
  ["Nachbearbeitung", "Post-processing"], ["Dateien umbenennen", "Renaming files"], ["Entpacken (Warteschlange)", "Extracting (queued)"], ["Tonspur-Bereinigung (Warteschlange)", "Audio track cleanup (queued)"], ["Tonspur-Bereinigung", "Audio track cleanup"], ["Aufräumen", "Cleaning up"],
  ["Videos verschieben", "Moving videos"], ["Verschachtelte Archive entpacken", "Extracting nested archives"],
  ["Benachrichtigungen", "Notifications"], ["Sprache, Darstellung, Verlauf", "Language, appearance, history"], ["Zugänge und Verwendungsregeln", "Accounts and usage rules"],
  ["Ordner, Ablauf, Download-Liste", "Folders, workflow, download list"], ["Parallele Downloads, Tempolimit, Proxy", "Parallel downloads, speed limit, proxy"], ["Ablauf, Ziel, Passwörter, Aufräumen", "Workflow, destination, passwords, cleanup"],
  ["Umbenennen, Tonspur, Sammelordner", "Renaming, audio track, library folder"], ["Discord-Meldungen", "Discord messages"], ["Updates, Sicherung, Logs", "Updates, backup, logs"],
  ["Sprache, Darstellung, Zwischenablage und Verlauf.", "Language, appearance, clipboard and history."], ["Ordner, Ablauf und Download-Liste.", "Folders, workflow and download list."], ["Gleichzeitige Downloads, Tempolimit, Proxy und Wiederverbindung.", "Simultaneous downloads, speed limit, proxy and reconnecting."],
  ["Ablauf, Ziel, Passwörter, Leistung und Aufräumen.", "Workflow, destination, passwords, performance and cleanup."], ["Umbenennen, deutsche Tonspur und Sammelordner nach dem Entpacken.", "Renaming, German audio track and library folder after extraction."], ["Discord-Meldungen zu Paketen, Restmenge und Stillstand.", "Discord messages about packages, remaining amount and stalls."],
  ["Updates, Sicherung und Logs.", "Updates, backup and logs."], ["Sprache und Darstellung", "Language and appearance"], ["Zwischenablage", "Clipboard"],
  ["Ordner", "Folders"], ["Ablauf", "Workflow"], ["Download-Liste", "Download list"],
  ["Gleichzeitige Downloads", "Simultaneous downloads"], ["Wiederverbindung", "Reconnecting"], ["Ziel", "Destination"],
  ["Aufräumen nach dem Entpacken", "Cleanup after extraction"], ["Dateinamen", "File names"], ["Sammelordner", "Library folder"],
  ["Pakete und Lauf", "Packages and run"], ["Restmenge", "Remaining amount"], ["Stillstand", "Stalls"],
  ["Entpackt fertige Archive schon, während der Rest des Pakets noch lädt.", "Extracts finished archives while the rest of the package is still downloading."], ["Gilt für „Exportieren“ unter Datei › Sicherung. Online-Schlüssel sichern nur Einstellungen.", "Applies to “Export” under File › Backup. Online keys back up settings only."], ["Einstellung suchen", "Search settings"],
  ["Suchergebnisse", "Search results"], ["Keine Einstellung gefunden.", "No setting found."], ["Ein Klick öffnet den Bereich und markiert die Einstellung.", "A click opens the section and highlights the setting."],
  ["Bereich", "Section"],
  ["Downloads", "Downloads"], ["Linksammler", "Link collector"], ["Einstellungen", "Settings"], ["Verlauf", "History"], ["Statistiken", "Statistics"],
  ["Datei", "File"], ["Hilfe", "Help"], ["Kontomenü", "Account menu"], ["Allgemein", "General"], ["Accounts", "Accounts"],
  ["Hauptnavigation", "Main navigation"], ["Globale Aktionen", "Global actions"], ["Anwendungsmenü", "Application menu"], ["Seitenleiste einklappen", "Collapse sidebar"], ["Seitenleiste ausklappen", "Expand sidebar"],
  ["Aktuelle Download-Geschwindigkeit (geglättet)", "Current download speed (smoothed)"], ["Einstellungsbereich", "Settings area"],
  ["Entpacken", "Extraction"], ["Geschwindigkeit", "Speed"], ["Geschwindigkeit & Proxy", "Speed & Proxy"], ["Bereinigung", "Cleanup"], ["Updates", "Updates"],
  ["Einstellungen speichern", "Save settings"], ["Änderungen verwerfen", "Discard changes"], ["Stellt den letzten gespeicherten Stand wieder her.", "Restores the last saved settings."], ["Ungespeicherte Änderungen verworfen", "Unsaved changes discarded"], ["Zwischenstand gespeichert – weitere Änderungen sind ungespeichert", "Progress saved – additional changes remain unsaved"], ["Gespeichert", "Saved"], ["Ungespeicherte Änderungen", "Unsaved changes"], ["Wird gespeichert…", "Saving…"], ["Speichern fehlgeschlagen", "Save failed"],
  ["Sprache", "Language"], ["Speicherort", "Storage location"], ["Download-Verhalten", "Download behavior"], ["Oberfläche und Bedienung", "Interface and controls"], ["Discord-Benachrichtigungen", "Discord notifications"],
  ["Speicherort, Download-Verhalten, Verlauf, Oberfläche und Benachrichtigungen.", "Storage location, download behavior, history, interface and notifications."], ["Hell", "Light"], ["Dunkel", "Dark"],
  ["Download-Ordner", "Download folder"], ["Paketname (optional)", "Package name (optional)"], ["Max. gleichzeitige Downloads", "Max. concurrent downloads"], ["Automatische Wiederholungen", "Automatic retries"],
  ["Zielordner für heruntergeladene Dateien.", "Destination folder for downloaded files."], ["Fehlende Arbeitsordner beim Start anlegen", "Create missing work folders on startup"], ["Erstellt fehlende Download-, Entpack- und Videosammelordner sofort beim Speichern sowie bei jedem Programmstart. Optionale Ordner werden nur bei aktiver Funktion angelegt; vorhandene Inhalte bleiben unverändert.", "Creates missing download, extraction, and video library folders immediately when settings are saved and on every application start. Optional folders are created only when their feature is enabled; existing contents remain unchanged."],
  ["Beim Start automatisch fortsetzen", "Resume automatically on startup"], ["Zwischenablage überwachen", "Monitor clipboard"], ["Verlauf speichern", "Save history"], ["Nur aktuelle Session", "Current session only"], ["Nur letzte 100 Einträge", "Last 100 entries only"], ["Nur letzte 250 Einträge", "Last 250 entries only"], ["Dauerhaft", "Permanent"],
  ["Maximale Verlauf-Einträge", "Maximum history entries"], ["Einträge löschen älter als (Tage)", "Delete entries older than (days)"], ["Neue Pakete eingeklappt zeigen", "Show new packages collapsed"], ["Animationen", "Animations"],
  ["Bei erkannten Zwischenablage-Links zum Linksammler wechseln", "Switch to Link Collector when clipboard links are detected"],
  ["Account-Reihenfolge", "Account order"], ["Account-Auswahl", "Account selection"], ["Account-Prioritäten", "Account priorities"],
  ["Automatisch verteilen", "Automatic distribution"], ["Feste Reihenfolge", "Fixed priority"], ["Keine Accounts vorhanden.", "No accounts available."],
  ["Der erste nutzbare Account hat Vorrang. Gesperrte Accounts werden übersprungen; laufende Downloads bleiben unverändert.", "The first usable account takes priority. Blocked accounts are skipped; active downloads remain unchanged."],
  ["Die bisherige automatische Account-Verteilung bleibt aktiv. Die Reihenfolge gilt erst im Modus Feste Reihenfolge.", "Existing automatic account distribution remains active. The order applies only in Fixed priority mode."],
  ["Standardmäßig aus: Links werden im Hintergrund gesammelt, ohne den aktuellen Tab zu wechseln. Gilt nur bei aktivierter Zwischenablage-Überwachung.", "Off by default: links are collected in the background without switching tabs. Applies only when clipboard monitoring is enabled."],
  ["In den Infobereich minimieren", "Minimize to tray"], ["Vor dem Löschen nachfragen", "Confirm before deleting"], ["Download-Liste mitsichern", "Include download list in backup"],
  ["Ferndiagnose-Einstellungen mitsichern", "Include remote diagnostics settings in backup"], ["Webhook-Adresse", "Webhook address"], ["Discord-Erwähnung (optional)", "Discord mention (optional)"],
  ["Melden, wenn ein Paket fertig ist", "Notify when a package completes"], ["Melden, wenn ein Paket fehlschlägt", "Notify when a package fails"], ["Melden, wenn alles fertig ist", "Notify when everything completes"],
  ["Erfolgsmeldungen senden", "Send success notifications"], ["Gesammelt (alle 2 Minuten)", "Grouped (every 2 minutes)"], ["Jedes Paket einzeln", "Each package individually"],
  ["Melden, wenn der gesamte Lauf fertig ist", "Notify when the entire run completes"], ["Melden, wenn die Restmenge unterschritten wird", "Notify when the remaining amount falls below the threshold"], ["Restmengenschwelle (GB)", "Remaining amount threshold (GB)"],
  ["Melden, wenn Downloads stillstehen", "Notify when downloads stall"], ["Stillstand bestätigen nach (Sek.)", "Confirm stall after (sec.)"], ["Frühestens erneut melden nach (Min.)", "Notify again after at least (min.)"], ["Melden, wenn Downloads wieder laufen", "Notify when downloads resume"],
  ["Quelle und Zeitpunkt der Update-Prüfung.", "Update source and check timing."], ["Aktualisierung", "Update"], ["Beim Start nach Updates suchen", "Check for updates on startup"], ["Update-Quelle", "Update source"],
  ["Jetzt nach einer neuen Version suchen", "Check for a new version now"], ["Nach Updates suchen", "Check for updates"], ["Quelle im Format Benutzer/Repository.", "Source in owner/repository format."],
  ["Update verfügbar", "Update available"], ["Eine neue Version ist bereit. Klicke hier, um sie zu installieren.", "A new version is ready. Click here to install it."], ["Update installieren", "Install update"],
  ["Später", "Later"], ["Jetzt aktualisieren", "Update now"], ["Changelog anzeigen", "Show changelog"], ["Update wird vorbereitet...", "Preparing update..."], ["Update-Fortschritt", "Update progress"],
  ["Pakete", "Packages"], ["Dateien", "Files"], ["Alle", "All"], ["Aktiv", "Active"], ["Wartend", "Queued"], ["Pausiert", "Paused"], ["Fertig", "Completed"], ["Fehler", "Errors"],
  ["Downloadansicht", "Download view"], ["Downloadfilter", "Download filters"], ["Nach Provider filtern", "Filter by provider"], ["Downloads durchsuchen", "Search downloads"], ["Downloadstatus", "Download status"],
  ["Seitenleiste einklappen", "Collapse sidebar"], ["Seitenleiste ausklappen", "Expand sidebar"], ["Informationen", "Information"], ["Alle sichtbaren Downloads auswählen", "Select all visible downloads"],
  ["Links hinzufügen", "Add links"], ["Start", "Start"], ["Pause", "Pause"], ["Stop", "Stop"], ["Zeitplan", "Schedule"], ["Nach oben", "Move up"], ["Nach unten", "Move down"],
  ["Umbenennen", "Rename"], ["Entfernen", "Remove"], ["Name", "Name"], ["Geladen / Größe", "Downloaded / size"], ["Fortschritt", "Progress"], ["Hoster", "Hoster"], ["Provider", "Provider"],
  ["Priorität", "Priority"], ["Status", "Status"], ["Aktion", "Action"], ["Alle Provider", "All providers"], ["Paket, Datei oder Provider", "Package, file or provider"], ["Alle ein-/ausklappen", "Expand/collapse all"],
  ["Hoch", "High"], ["Normal", "Normal"], ["Niedrig", "Low"], ["In Warteschlange", "Queued"], ["Abgeschlossen", "Completed"], ["Entpackt", "Extracted"], ["Automatisch entpacken", "Extract automatically"],
  ["Filter", "Filter"], ["Liste leeren", "Clear list"], ["Sitzung", "Session"], ["Gesamt", "Total"], ["Verbleibend", "Remaining"], ["Bereit", "Ready"], ["Download läuft", "Download running"], ["Wartet", "Waiting"], ["Offline", "Offline"],
  ["Übersicht", "Overview"], ["Verwendungsregeln", "Usage rules"], ["Laufzeit", "Runtime"], ["Accountverwaltung", "Account management"], ["Accounts hinzufügen, prüfen und verwalten.", "Add, check and manage accounts."],
  ["Provider-Laufzeit", "Provider runtime"], ["Account-Laufzeit", "Account runtime"], ["Aktive Downloads", "Active downloads"], ["Erfolgsquote · Diese Sitzung", "Success rate · This session"], ["Zuletzt verwendet", "Last used"], ["Cooldown / Grund", "Cooldown / reason"],
  ["Noch keine Accounts konfiguriert.", "No accounts configured yet."], ["Noch keine Laufzeitdaten verfügbar.", "No runtime data available yet."], ["Noch nicht in dieser Sitzung", "Not yet in this session"], ["Gerade eben", "Just now"], ["gerade eben", "just now"], ["Prüfung", "Checking"], ["Tageslimit", "Daily limit"], ["Cooldown", "Cooldown"],
  ["aktiver Download", "active download"], ["aktive Downloads", "active downloads"], ["heute", "today"], ["Account deaktiviert", "Account disabled"], ["Tageslimit erreicht", "Daily limit reached"], ["Anmeldung ungültig", "Invalid login"], ["Rate-Limit aktiv", "Rate limit active"], ["Traffic- oder Kontolimit erreicht", "Traffic or account limit reached"], ["Vorübergehender Cooldown", "Temporary cooldown"], ["Provider oder Link vorübergehend nicht verfügbar", "Provider or link temporarily unavailable"],
  ["Accounts zum Herunterladen verwenden", "Use accounts for downloads"], ["Download-Traffic übrig", "Download traffic remaining"], ["Download-Traffic (letzte 24 Stunden)", "Download traffic (last 24 hours)"], ["Entpackte Dateien verschieben", "Moving extracted files"], ["Benutzername", "Username"], ["E-Mail", "Email"], ["Verfallsdatum", "Expiration date"], ["Passwort/Zugang", "Password/access"],
  ["Account hinzufügen", "Add account"], ["Ausgewählte prüfen", "Check selected"], ["Ausgewählte entfernen", "Remove selected"], ["Aktivieren", "Enable"], ["Deaktivieren", "Disable"], ["Noch nicht geprüft", "Not checked yet"], ["Geprüft", "Checked"],
  ["Aktiviert", "Enabled"], ["Aktionen", "Actions"], ["Deaktiviert", "Disabled"], ["Premium aktiv", "Premium active"], ["API-Key aktiv", "API key active"], ["API-Account", "API account"], ["API-Key", "API key"],
  ["Ungültiger API-Key (nicht autorisiert)", "Invalid API key (not authorized)"], ["Free Account", "Free account"], ["Unbeschränkt", "Unlimited"], ["Keine Accounts eingerichtet", "No accounts configured"],
  ["Ablauf, Ziel, Tonspur, Ablageform und Leistung.", "Workflow, destination, audio track, layout and performance."], ["Ziel und Ablauf", "Destination and workflow"], ["Entpacken nach", "Extract to"],
  ["Zielordner für entpackte Dateien.", "Destination folder for extracted files."], ["Benötigt ffmpeg.", "Requires ffmpeg."],
  ["Wählen", "Choose"], ["Automatisch entpacken", "Extract automatically"], ["Bereits Entpacktes überspringen", "Skip already extracted files"], ["Entpackte Einträge ausblenden", "Hide extracted entries"],
  ["Entpacken auch ohne laufende Sitzung", "Extract without an active session"], ["Deutsche Tonspur", "German audio track"], ["Nur deutsche Tonspur behalten", "Keep German audio track only"], ["Welche Tonspur behalten", "Audio track to keep"],
  ["Ablageform", "Output layout"], ["Automatisch umbenennen", "Rename automatically"], ["In Paket-Unterordner ablegen", "Store in package subfolder"], ["Videos in Sammelordner verschieben", "Move videos to library folder"],
  ["Video-Sammelordner", "Video library folder"], ["Leistung", "Performance"], ["Hybrid-Entpacken", "Hybrid extraction"], ["Gleichzeitige Entpackungen", "Concurrent extractions"], ["CPU-Priorität beim Entpacken", "CPU priority during extraction"],
  ["Passwörter", "Passwords"], ["Passwortliste für Archive", "Archive password list"], ["Ein Passwort pro Zeile", "One password per line"], ["Hoch (80% CPU)", "High (80% CPU)"], ["Mittel (50% CPU)", "Medium (50% CPU)"], ["Niedrig (25% CPU)", "Low (25% CPU)"],
  ["Tempo, Proxy, Wiederverbindung und zeitgesteuerte Bandbreitenregeln.", "Speed, proxy, reconnection and scheduled bandwidth rules."], ["Tempo-Begrenzung", "Speed limit"], ["Geschwindigkeit begrenzen", "Limit speed"],
  ["Höchstgeschwindigkeit (MB/s)", "Maximum speed (MB/s)"], ["Limit gilt für", "Limit applies to"], ["Verbindung", "Connection"], ["Automatisch neu verbinden", "Reconnect automatically"], ["Wartezeit vor neuem Versuch (Sek.)", "Wait before retry (sec.)"],
  ["Von (Stunde)", "From (hour)"], ["Bis (Stunde)", "To (hour)"], ["Limit (MB/s)", "Limit (MB/s)"], ["Zeitregel aktiviert", "Schedule rule enabled"], ["Zeitregel entfernen", "Remove schedule rule"],
  ["Bandbreitenplanung", "Bandwidth schedule"], ["Jede Regel legt für ein Zeitfenster ein eigenes Limit fest.", "Each rule sets a separate limit for a time window."], ["Weitere Zeitregel", "Additional schedule rule"], ["Zeitregel hinzufügen", "Add schedule rule"],
  ["Integritätsprüfung und Aufräumen nach Downloads und Entpacken.", "Integrity checks and cleanup after downloading and extraction."], ["Prüfung", "Verification"], ["Dateien auf Fehler prüfen", "Check files for errors"],
  ["Nach dem Entpacken", "After extraction"], ["Link-Dateien danach entfernen", "Remove link files afterward"], ["Vorschau-Dateien danach entfernen", "Remove sample files afterward"], ["Archive nach dem Entpacken", "Archives after extraction"],
  ["Fertige Downloads und Konflikte", "Completed downloads and conflicts"], ["Fertige Downloads aus der Liste", "Completed downloads in the list"], ["Bei gleichnamigen Dateien", "When files have the same name"],
  ["Hinzufügen", "Add"], ["Aktualisieren", "Refresh"], ["＋ Hinzufügen", "＋ Add"], ["− Entfernen", "− Remove"], ["↻ Aktualisieren", "↻ Refresh"], ["↻ Aktive aktualisieren", "↻ Refresh active"], ["↻ Alle aktualisieren", "↻ Refresh all"], ["Prüft nur aktivierte Accounts.", "Checks enabled accounts only."], ["Prüft alle angelegten Accounts, auch deaktivierte.", "Checks all configured accounts, including disabled accounts."], ["Provider-Reihenfolge", "Provider order"], ["Lege fest, in welcher Reihenfolge verfügbare Provider verwendet werden.", "Choose the order in which available providers are used."],
  ["Automatischer Fallback", "Automatic fallback"], ["Zugangsdaten lokal speichern", "Store credentials locally"], ["Hoster-Routing", "Hoster routing"], ["Eigene Zuordnungen überschreiben für den jeweiligen Hoster die Standardreihenfolge.", "Custom assignments override the default order for each hoster."],
  ["Rotations-Verlauf", "Rotation history"], ["Sammlung", "Collection"], ["URL oder Rohzeile", "URL or raw line"], ["Zeile", "Line"], ["Paket / Datei", "Package / file"], ["Größe", "Size"], ["Gestartet", "Started"], ["Beendet", "Finished"],
  ["Alle Einträge", "All entries"], ["Heute", "Today"], ["Letzte 7 Tage", "Last 7 days"], ["Älter", "Older"], ["Gelöscht", "Deleted"], ["Fehlgeschlagen", "Failed"],
  ["Dauer", "Duration"], ["Durchschnitt", "Average"], ["Zielordner", "Destination folder"], ["Verlaufsfilter", "History filters"], ["Verlauf leeren", "Clear history"], ["Verlaufsaktionen", "History actions"],
  ["Einträge", "Entries"], ["Erneut hinzufügen", "Add again"], ["Im Ordner zeigen", "Show in folder"], ["Auswahl löschen", "Clear selection"], ["Gesamtverlauf löschen", "Delete all history"], ["Verlauf durchsuchen", "Search history"], ["Name, Pfad, Hoster oder Provider", "Name, path, hoster or provider"],
  ["Verlaufstabelle", "History table"], ["Verlaufsseiten", "History pages"], ["Vorherige Verlaufsseite", "Previous history page"], ["Nächste Verlaufsseite", "Next history page"], ["Zurück", "Back"], ["Vor", "Next"], ["Verlauf wird geladen", "Loading history"], ["Die gespeicherten Einträge werden geladen.", "Saved entries are being loaded."], ["Verlauf wird geladen. Die gespeicherten Einträge werden geladen.", "History is loading. Saved entries are being loaded."], ["Noch kein Verlauf", "No history yet"], ["Keine passenden Einträge", "No matching entries"],
  ["Abgeschlossene und gelöschte Pakete erscheinen hier.", "Completed and deleted packages appear here."], ["Passe Filter oder Suche an.", "Adjust the filter or search."], ["Öffne die Ansicht erneut, um es noch einmal zu versuchen.", "Open the view again to retry."],
  ["Alle sichtbaren Einträge auswählen", "Select all visible entries"], ["Details anzeigen", "Show details"], ["Details ausblenden", "Hide details"],
  ["Download gestartet", "Download started"], ["Download beendet", "Download finished"], ["Nachbearbeitung gestartet", "Post-processing started"], ["Gesamtdauer", "Total duration"],
  ["Erfolgreich / Fehlgeschlagen / Abgebrochen", "Successful / Failed / Cancelled"], ["Archive / Parts / Ausgaben", "Archives / parts / outputs"], ["Fehlerphase", "Failure phase"], ["Fehlerkategorie", "Error category"],
  ["Download / Offline / Entpacken / Remux / Cleanup / Nachbearbeitung", "Download / Offline / Extraction / Remux / Cleanup / Post-processing"], ["Downloaddauer (Altbestand)", "Download duration (legacy)"],
  ["Archivvorgänge", "Archive operations"], ["Remuxvorgänge", "Remux operations"], ["Keine Archivvorgänge", "No archive operations"], ["Keine Remuxvorgänge", "No remux operations"],
  ["Sichtbar:", "Visible:"], ["pro Seite", "per page"],
  ["Verfügbarkeit", "Availability"], ["Hinzugefügt am", "Added on"], ["Ungeprüft", "Unchecked"], ["Paket gestoppt", "Package stopped"], ["Alle anzeigen", "Show all"], ["Planen", "Schedule"], ["Startzeit", "Start time"], ["Starttag", "Start day"], ["Ab heute", "Starting today"], ["Ab morgen", "Starting tomorrow"], ["Bitte eine gültige Startzeit auswählen.", "Select a valid start time."],
  ["Keine Downloads", "No downloads"], ["Keine passenden Downloads", "No matching downloads"], ["Füge Links hinzu, um Downloads vorzubereiten.", "Add links to prepare downloads."], ["Passe Filter oder Suche an.", "Adjust the filter or search."],
  ["Entpackte Downloads sind ausgeblendet", "Extracted downloads are hidden"], ["Deaktiviere „Entpackte Einträge ausblenden“, um sie wieder anzuzeigen.", "Disable “Hide extracted entries” to show them again."], ["Downloads können derzeit nicht gestartet werden", "Downloads cannot be started right now"],
  ["Keine Links gesammelt", "No links collected"], ["Keine passenden Links", "No matching links"], ["Füge Links oder Text ein, um sie zu sammeln.", "Paste links or text to collect them."], ["Links durchsuchen", "Search links"],
  ["Datenmenge", "Data volume"], ["Sitzungszähler", "Session counter"], ["Sieben Tage", "Seven days"], ["30 Tage", "30 days"], ["Zeitraum", "Period"], ["Erfolgreich", "Successful"],
  ["Letzte 24 Stunden", "Last 24 hours"], ["Letzte sieben Tage", "Last seven days"], ["Letzte 30 Tage", "Last 30 days"], ["Seit Beginn der Statistikaufzeichnung", "Since statistics tracking began"],
  ["Account-Traffic der vergangenen 24 Stunden.", "Account traffic over the past 24 hours."], ["Letzte 24 Stunden: Werte seit Beginn der Aufzeichnung.", "Last 24 hours: values since tracking began."],
  ["Heutige Werte stammen aus der lokalen Statistikaufzeichnung.", "Today's values come from local statistics tracking."], ["Datenmenge und Dateien stammen aus den Gesamtzählern; Ergebnisse und Durchschnitt seit Beginn der Statistikaufzeichnung.", "Data volume and files come from the total counters; results and averages cover the period since statistics tracking began."],
  ["Dateien werden nicht minutengenau nach Account erfasst", "File counts are not tracked per account at minute precision"], ["Ergebnisse werden nicht minutengenau nach Account erfasst", "Results are not tracked per account at minute precision"],
  ["Aktive Downloadzeit wird nur tagesweise erfasst", "Active download time is tracked by day only"], ["Fehler werden nicht minutengenau nach Account erfasst", "Errors are not tracked per account at minute precision"],
  ["Noch keine aktive Downloadzeit mit übertragenen Daten erfasst", "No active download time with transferred data has been recorded yet"], ["In den vergangenen 24 Stunden wurde noch kein Account-Traffic erfasst.", "No account traffic has been recorded in the past 24 hours."], ["In diesem Zeitraum wurden noch keine Providerwerte erfasst.", "No provider values have been recorded for this period."],
  ["Sitzungszähler und Ergebnisse der aktuellen Queue werden angezeigt.", "Session counters and results for the current queue are shown."], ["Sitzung zurücksetzen", "Reset session"], ["Gesamt zurücksetzen", "Reset total"], ["Fehler zurücksetzen", "Reset errors"],
  ["Bandbreitenverlauf", "Bandwidth history"], ["Bandbreitenverlauf der letzten 60 Sekunden", "Bandwidth history for the last 60 seconds"], ["Stündlicher Datenverlauf", "Hourly data volume"], ["Tagesverlauf", "Daily data volume"], ["Gesamtverlauf", "Overall data volume"], ["Letzte 24 Stunden · stündlich nach Account", "Last 24 hours · hourly by account"], ["Letzte 7 Tage · täglich nach Account", "Last 7 days · daily by account"], ["Letzte 30 Tage · täglich nach Account", "Last 30 days · daily by account"], ["Keine Downloads in diesem Abschnitt", "No downloads in this period"], ["Provider", "Provider"], ["Daten", "Data"], ["Ergebnisse", "Results"],
  ["Nie", "Never"], ["Sofort", "Immediately"], ["Beim App-Start", "On app startup"], ["Sobald Paket fertig ist", "When package completes"], ["Überschreiben", "Overwrite"], ["Überspringen", "Skip"], ["Nachfragen", "Ask"],
  ["Wenn ein Quelllink offline geht", "When a source link goes offline"], ["Betroffenen Archivsatz überspringen", "Skip affected archive set"], ["Gesamtes Paket überspringen", "Skip entire package"],
  ["Beim Archivsatz werden alle noch offenen Teile desselben Mehrteil-Archivs übersprungen. Bereits abgeschlossene Downloads bleiben erhalten.", "For an archive set, all remaining parts of the same multipart archive are skipped. Completed downloads are kept."],
  ["Übersprungen (Paket enthält Offline-Link)", "Skipped (package contains offline link)"], ["Übersprungen (Archivteil offline)", "Skipped (archive part offline)"], ["Übersprungen (Offline-Link im Zusammenhang)", "Skipped (related source link offline)"],
  ["Abbrechen", "Cancel"], ["Speichern", "Save"], ["Schließen", "Close"], ["Löschen", "Delete"], ["Suchen", "Search"], ["Zurücksetzen", "Reset"], ["Nur fehlerhafte Dateien zurücksetzen", "Reset failed files only"], ["Gesamtes Paket zurücksetzen", "Reset entire package"], ["Ausgewählte Pakete vollständig zurücksetzen", "Reset selected packages completely"], ["Testen", "Test"], ["Öffnen", "Open"],
  ["Noch keine Downloads", "No downloads yet"], ["Füge Links hinzu, um den ersten Download zu starten.", "Add links to start the first download."], ["Keine passenden Downloads", "No matching downloads"], ["Alle anzeigen", "Show all"],
  ["Neue Sammlung", "New collection"], ["Linksammler-Aktionen", "Link collector actions"], ["Linksammler-Filter", "Link collector filters"], ["Links erfassen", "Capture links"], ["DLC importieren", "Import DLC"], ["Datei importieren", "Import file"],
  ["Pakete:", "Packages:"], ["Links:", "Links:"], ["Downloads übergeben", "Transfer downloads"], ["Analyse läuft im Hintergrund", "Analysis is running in the background"], ["Name, URL oder Hoster", "Name, URL, or host"], ["Teilweise online", "Partially online"],
  ["Suche und Paketdarstellung", "Search and package display"], ["Gesammelte Downloadpakete", "Collected download packages"], ["Hinzugefügt", "Added"], ["Passe Suche oder Statusfilter an.", "Adjust the search or status filter."],
  ["Die ersten Links erscheinen sofort nach dem Import.", "The first links appear immediately after import."], ["Links werden vorbereitet", "Links are being prepared"], ["Füge Links hinzu, um Pakete vor dem Download zu prüfen.", "Add links to check packages before downloading."], ["Links erscheinen sofort und werden anschließend im Hintergrund geprüft.", "Links appear immediately and are then checked in the background."], ["Eine URL pro Zeile", "One URL per line"], ["Keine übertragbaren Links ausgewählt", "No transferable links selected"], ["Alle sichtbaren Links auswählen", "Select all visible links"], ["Der Linksammler ist zu groß, um gespeichert zu werden.", "The link collector is too large to save."], ["Der Queue-Export ist ungültig.", "The queue export is invalid."], ["Der Queue-Export enthält ungültiges JSON.", "The queue export contains invalid JSON."], ["Linksammler-Payload ist ungültig", "Link collector payload is invalid"], ["Linksammler-Anreicherung ist ungültig", "Link collector enrichment is invalid"], ["Linksammler-Speicherzustand ist ungültig", "Link collector persistence state is invalid"],
  ["Sammlung verarbeiten", "Process collection"], ["Queue exportieren", "Export queue"], ["An Downloads übergeben", "Send to downloads"], ["Auswahl entfernen", "Remove selection"], ["Ausgewählte Links löschen", "Delete selected links"], ["Links löschen", "Delete links"], ["Die ausgewählten Links werden aus der Sammlung entfernt. Dieser Schritt kann nicht rückgängig gemacht werden.", "The selected links will be removed from the collection. This action cannot be undone."], ["Gesammelte Links", "Collected links"],
  ["Auswahl", "Selection"], ["Links werden verarbeitet", "Processing links"], ["Die laufende Aktion wird abgeschlossen.", "The current action is being completed."], ["Die lokale Sammlung bleibt unverändert.", "The local collection remains unchanged."],
  ["Passe die Suche an oder lösche den Filter.", "Adjust the search or clear the filter."], ["Füge Links hinzu oder importiere eine vorhandene Liste.", "Add links or import an existing list."], ["Keine passenden Links", "No matching links"], ["Noch keine Links", "No links yet"],
  ["Link auswählen", "Select link"], ["Lokal", "Local"], ["Übernehmen", "Apply"], ["Eine URL oder Rohzeile pro Zeile", "One URL or raw line per line"],
  ["Die Accountdaten werden aktualisiert.", "Account data is being updated."], ["Accountdaten werden aktualisiert.", "Account data is being updated."], ["Accounts werden geladen", "Loading accounts"], ["Die gespeicherten Accounts bleiben unverändert.", "Saved accounts remain unchanged."], ["Keine passenden Dienste oder Zugangstypen gefunden.", "No matching services or access types found."],
  ["Füge einen Account hinzu, um Downloads über einen Anbieter zu starten.", "Add an account to start downloads through a provider."], ["Noch keine Accounts", "No accounts yet"], ["Keine Provider konfiguriert.", "No providers configured."],
  ["Keine eigenen Zuordnungen.", "No custom assignments."], ["Hoster-Routing hinzufügen", "Add hoster routing"], ["Hoster hinzufügen…", "Add hoster…"], ["Eigener Hoster…", "Custom hoster…"], ["Noch keine Rotations-Ereignisse.", "No rotation events yet."],
  ["Prüfen und speichern", "Check and save"], ["Wähle einen Dienst und trage die passenden Zugangsdaten ein.", "Choose a service and enter the matching credentials."], ["Accounts durchsuchen", "Search accounts"],
  ["Dienst / Zugangstyp", "Service / access type"], ["Dienst", "Service"], ["Typ/Funktion", "Type/function"], ["Dienst oder Zugangstyp suchen", "Search service or access type"], ["Zugangstyp suchen, z. B. API oder Web", "Search access type, e.g. API or web"], ["Dienst filtern", "Filter service"], ["Alle Dienste", "All services"], ["Account-Typ filtern", "Filter account type"], ["Verfügbare Account-Typen", "Available account types"], ["Keine passenden Account-Typen.", "No matching account types."],
  ["Prüfen", "Check"], ["Bearbeite ausschließlich den ausgewählten Account.", "Edit only the selected account."], ["Account bearbeiten", "Edit account"], ["Account aktiviert", "Account enabled"], ["Der ausgewählte Real-Debrid-Account wurde nicht gefunden.", "The selected Real-Debrid account was not found."],
  ["Immer erste Tonspur", "Always first audio track"], ["Pro Download", "Per download"], ["Keine Archive löschen", "Do not delete archives"], ["Archive in Papierkorb", "Move archives to recycle bin"], ["Archive löschen", "Delete archives"],
  ["Accounts und Verwendungsregeln.", "Accounts and usage rules."], ["Premium Account", "Premium account"], ["Zugang ungültig", "Invalid access"], ["Prüft…", "Checking…"], ["Geschützter Zugang", "Protected access"],
  ["Der ausgewählte Mega-Debrid-Account wurde nicht gefunden.", "The selected Mega-Debrid account was not found."], ["Der ausgewählte Debrid-Link-Key wurde nicht gefunden.", "The selected Debrid-Link key was not found."],
  ["Das Tageslimit muss eine positive Zahl oder 0 sein.", "The daily limit must be a positive number or 0."], ["Login und Passwort werden benötigt.", "Login and password are required."],
  ["Der Login darf keinen Doppelpunkt oder Zeilenumbruch enthalten.", "The login must not contain a colon or line break."], ["Das Passwort darf keinen Zeilenumbruch enthalten.", "The password must not contain a line break."],
  ["Dieser Mega-Debrid-Login ist bereits vorhanden.", "This Mega-Debrid login already exists."], ["Der API-Key wird benötigt.", "The API key is required."], ["Beim Bearbeiten ist genau ein API-Key erlaubt.", "Exactly one API key is allowed when editing."],
  ["Dieser Debrid-Link-Key ist bereits vorhanden.", "This Debrid-Link key already exists."], ["Der Zugangstoken wird benötigt.", "The access token is required."], ["Die Prüfung hat keinen Account zurückgegeben.", "The check returned no account."],
  ["Die Prüfung hat mehr als den ausgewählten Account zurückgegeben.", "The check returned more than the selected account."], ["Die Prüfung hat den falschen Account zurückgegeben.", "The check returned the wrong account."], ["Zugangsdaten ungültig", "Invalid credentials"],
  ["Für diesen Zeitraum werden noch keine historischen Daten gespeichert.", "Historical data is not stored for this time range yet."], ["Keine abgeschlossenen oder fehlgeschlagenen Ergebnisse", "No completed or failed results"],
  ["Heutige Daten stammen aus den lokalen Provider-Nutzungszählern des aktuellen Kalendertags.", "Today's data comes from the local provider usage counters for the current calendar day."],
  ["Provider-Nutzung heute", "Provider usage today"], ["Dateianzahlen werden nicht tagesweise gespeichert", "File counts are not stored by day"], ["Ergebnisse werden nicht tagesweise gespeichert", "Results are not stored by day"],
  ["Durchschnittsgeschwindigkeit wird nicht tagesweise gespeichert", "Average speed is not stored by day"], ["Fehler werden nicht tagesweise gespeichert", "Errors are not stored by day"],
  ["Gesamtwerte stammen aus dauerhaft gespeicherten Zählern. Ergebnisse und Geschwindigkeiten werden nicht historisch gespeichert.", "Totals come from permanently stored counters. Results and speeds are not stored historically."],
  ["Gesamtzähler", "Total counter"], ["Ergebnisse werden nicht dauerhaft gespeichert", "Results are not stored permanently"], ["Durchschnittsgeschwindigkeit wird nicht dauerhaft gespeichert", "Average speed is not stored permanently"],
  ["Fehler werden nicht dauerhaft gespeichert", "Errors are not stored permanently"], ["Aktuelle Queue", "Current queue"], ["Letzter beendeter Lauf", "Last completed run"],
  ["Während des laufenden Durchgangs nicht als Gesamtwert verfügbar", "Unavailable as a total while the run is active"], ["Kein beendeter Lauf mit Ergebnissen verfügbar", "No completed run with results available"],
  ["Sitzungszähler und Ergebnisse des zuletzt beendeten Laufs werden angezeigt.", "Session counters and results from the last completed run are shown."], ["Nicht verfügbar", "Unavailable"],
  ["Heute wurden noch keine Providerbytes erfasst.", "No provider bytes have been recorded today."], ["Noch keine gespeicherten Providerbytes vorhanden.", "No stored provider bytes available yet."],
  ["In der aktuellen Queue sind noch keine Providerwerte vorhanden.", "No provider values are available in the current queue yet."], ["Statistik-Zeitraum", "Statistics time range"], ["Statistik-Dashboard", "Statistics dashboard"],
  ["Statistiken zurücksetzen", "Reset statistics"], ["Sitzungsstatistik zurücksetzen", "Reset session statistics"], ["Die Zähler, Downloadmenge und Geschwindigkeitsdaten der aktuellen Sitzung werden gelöscht. Dieser Schritt kann nicht rückgängig gemacht werden.", "The counters, download volume, and speed data for the current session will be deleted. This action cannot be undone."], ["Gesamtstatistik zurücksetzen", "Reset total statistics"], ["Alle dauerhaft gespeicherten Download- und Providerstatistiken werden gelöscht. Dieser Schritt kann nicht rückgängig gemacht werden.", "All permanently stored download and provider statistics will be deleted. This action cannot be undone."], ["Erfolgsquote", "Success rate"], ["Live aus der aktuellen Renderer-Sitzung", "Live from the current renderer session"],
  ["Sammlung entfernen", "Remove collection"],
  ["Kontextmenü", "Context menu"], ["Die Oberfläche hat einen Fehler ausgelöst", "The interface encountered an error"],
  ["Die Anzeige wurde gestoppt, um Datenverlust zu vermeiden. Die laufenden Downloads im Hintergrund sind nicht betroffen. Der Fehler wurde ins Log geschrieben.", "The interface was stopped to prevent data loss. Downloads running in the background are not affected. The error was written to the log."],
  ["Oberfläche neu laden", "Reload interface"], ["Unbekannter Fehler", "Unknown error"],
  ["Direkter Zugriff über API-Token.", "Direct access via API token."], ["Login über Browserfenster statt Token.", "Login through a browser window instead of a token."],
  ["Login:Passwort-Paare für Mega-Debrid (API). Mehrere Accounts zeilenweise für Multi-Account.", "Login:password pairs for Mega-Debrid (API). Enter multiple accounts on separate lines for multi-account."],
  ["Login:Passwort-Paare für Mega-Debrid (Web). Mehrere Accounts zeilenweise für Multi-Account.", "Login:password pairs for Mega-Debrid (Web). Enter multiple accounts on separate lines for multi-account."],
  ["Cookie-Import aus dem Browser statt API-Token.", "Import cookies from the browser instead of using an API token."], ["Direkter Zugriff über API-Key.", "Direct access via API key."],
  ["Login über Browserfenster für reCAPTCHA.", "Login through a browser window for reCAPTCHA."], ["Direkter Login für ddownload.com und ddl.to.", "Direct login for ddownload.com and ddl.to."],
  ["API-Key für 1fichier.com.", "API key for 1fichier.com."], ["API-Key(s) für debrid-link.com. Mehrere Keys zeilenweise für Multi-Account.", "API key(s) for debrid-link.com. Enter multiple keys on separate lines for multi-account."],
  ["Login für linksnappy.com mit Benutzername und Passwort.", "Login for linksnappy.com with username and password."], ["Login:Passwort (API)", "Login:password (API)"], ["Login:Passwort (Web)", "Login:password (Web)"],
  ["Login + Passwort", "Login + password"], ["Login gespeichert", "Login saved"], ["API-Key gespeichert", "API key saved"], ["Zugang gespeichert", "Access saved"], ["Nicht hinterlegt", "Not stored"],
  ["Bitte zuerst einen Account-Typ auswählen.", "Select an account type first."], ["Nicht angegeben", "Not specified"], ["Nur per API-Key sichtbar", "Visible only via API key"],
  ["abgebrochen (fataler Fehler)", "cancelled (fatal error)"], ["übersprungen (bis zum Tagesreset gesperrt)", "skipped (blocked until daily reset)"], ["übersprungen (Cooldown aktiv)", "skipped (cooldown active)"],
  ["übersprungen (deaktiviert)", "skipped (disabled)"], ["übersprungen (Tageslimit erreicht)", "skipped (daily limit reached)"], ["übersprungen (Host-Cooldown)", "skipped (host cooldown)"],
  ["Provider-weiter Fehler, restliche Keys übersprungen", "Provider-wide error, remaining keys skipped"], ["Netzwerk-Kaskade, restliche Keys übersprungen", "Network cascade, remaining keys skipped"],
  ["Key ist manuell deaktiviert.", "Key is manually disabled."], ["Lokales Tageslimit erreicht.", "Local daily limit reached."], ["Live-Status wird geladen.", "Loading live status."],
  ["Der Hoster ist laut Debrid-Link aktuell offline.", "The hoster is currently offline according to Debrid-Link."], ["Key ist nutzbar.", "Key is usable."], ["Download starten für Statistiken", "Start a download for statistics"],
  ["Download fertig | Prüfe Integrität...", "Download complete | Checking integrity..."], ["Starte Installer...", "Starting installer..."], ["Installer gestartet", "Installer started"],
  ["Verlauf konnte nicht geladen werden", "History could not be loaded"], ["Debrid-Link ist nicht konfiguriert", "Debrid-Link is not configured"], ["Entpacken -", "Extraction -"],
  ["Nur API aktiv. Kein Web-Fallback.", "API only. No web fallback."], ["Nur Web aktiv. Kein API-Fallback.", "Web only. No API fallback."], ["Login kann bei Bedarf direkt aus der Liste geöffnet werden.", "The login can be opened directly from the list when needed."],
  ["Cookie-Import lässt sich direkt aus der Liste erneut starten.", "Cookie import can be started again directly from the list."], ["Lade Status", "Load status"], ["Rapidgator-Status wird aktualisiert.", "RapidGator status is being updated."],
  ["Rapidgator-Status kann direkt aus der Liste geladen werden.", "RapidGator status can be loaded directly from the list."], ["Status basiert auf den zuletzt gespeicherten AllDebrid-Daten.", "Status is based on the last saved AllDebrid data."],
  ["Update wird vorbereitet", "Preparing update"], ["Stilles Update gestartet - App wird neu gestartet", "Silent update started - the app will restart"], ["Einstellungen gespeichert", "Settings saved"],
  ["Real-Debrid Login-Fenster geöffnet", "Real-Debrid login window opened"], ["AllDebrid Login-Fenster geöffnet", "AllDebrid login window opened"], ["Keine Cookie-Datei ausgewählt", "No cookie file selected"],
  ["Keine Mega-Debrid-/Debrid-Link-Accounts zum Prüfen konfiguriert.", "No Mega-Debrid or Debrid-Link accounts configured for checking."], ["Keine prüfbaren Accounts konfiguriert.", "No checkable accounts configured."], ["Keine aktiven prüfbaren Accounts konfiguriert.", "No active checkable accounts configured."], ["Account aktiviert", "Account enabled"], ["Account deaktiviert", "Account disabled"],
  ["Account entfernen", "Remove account"], ["Account entfernt", "Account removed"], ["Key entfernen", "Remove key"], ["Key entfernt", "Key removed"], ["Accounts aktiviert", "Accounts enabled"], ["Accounts deaktiviert", "Accounts disabled"],
  ["Für diesen Account ist keine direkte Statusprüfung verfügbar.", "Direct status checking is not available for this account."], ["Keine gespeicherten Links vorhanden", "No saved links available"], ["Keine Links hinzugefügt", "No links added"],
  ["Fehler beim Hinzufügen", "Error while adding"], ["Verlaufseintrag entfernen", "Remove history entry"], ["Verlaufseinträge entfernen", "Remove history entries"], ["Diesen Eintrag aus dem Verlauf entfernen?", "Remove this entry from history?"],
  ["Einige Verlaufseinträge konnten nicht entfernt werden", "Some history entries could not be removed"], ["Wirklich alle Einträge aus dem Verlauf entfernen?", "Remove all entries from history?"], ["Verlauf geleert", "History cleared"],
  ["Verlauf konnte nicht geleert werden", "History could not be cleared"], ["Zielordner geöffnet", "Destination folder opened"], ["Verlaufseintrag wurde nicht gefunden", "History entry was not found"],
  ["Der gespeicherte Zielordner ist ungültig", "The saved destination folder is invalid"], ["Der gespeicherte Zielordner existiert nicht mehr", "The saved destination folder no longer exists"],
  ["Das gespeicherte Ziel ist kein Ordner", "The saved destination is not a folder"], ["Zielordner konnte nicht geöffnet werden", "Destination folder could not be opened"], ["Bitte zuerst mindestens einen Hoster-Account eintragen", "Add at least one hoster account first"],
  ["Start abgebrochen", "Start cancelled"], ["Keine gültigen Links gefunden", "No valid links found"], ["Keine gültigen Links in den DLC-Dateien gefunden", "No valid links found in the DLC files"],
  ["Keine gültigen Links in den Import-Dateien gefunden", "No valid links found in the import files"], ["Links per Drag-and-Drop eingefügt", "Links added by drag and drop"], ["Queue exportiert", "Queue exported"],
  ["Keine gültigen Links in der Datei gefunden", "No valid links found in the file"], ["Sicherung exportiert", "Backup exported"], ["Online-Schlüssel erstellt", "Online key created"],
  ["Sicherung schützen", "Protect backup"], ["Sicherung entsperren", "Unlock backup"], ["Lege eine Passphrase für diese Sicherung fest. Sie wird nicht gespeichert und wird beim Import erneut benötigt.", "Set a passphrase for this backup. It is not stored and will be required again during import."],
  ["Diese Sicherung ist mit einer Passphrase geschützt.", "This backup is protected with a passphrase."], ["Passphrase", "Passphrase"], ["Passphrase bestätigen", "Confirm passphrase"],
  ["Bitte eine Passphrase eingeben", "Enter a passphrase"], ["Die Passphrasen stimmen nicht überein", "The passphrases do not match"], ["Sicherung exportieren", "Export backup"], ["Sicherung importieren", "Import backup"],
  ["Online-Sicherung konnte nicht erstellt werden. Verbindung und serverseitige Schlüsselwiederherstellung prüfen.", "Online backup could not be created. Check the connection and server-side key recovery configuration."], ["Online-Sicherung konnte nicht geladen werden. Schlüssel prüfen und erneut versuchen.", "Online backup could not be loaded. Check the key and try again."],
  ["Online-Schlüssel kopiert", "Online key copied"], ["Schlüssel konnte nicht kopiert werden", "Key could not be copied"], ["Support-Bundle exportiert", "Support bundle exported"],
  ["Support-Trace für 2 Stunden aktiviert", "Support trace enabled for 2 hours"], ["Support-Trace deaktiviert", "Support trace disabled"], ["Keine akuten Warnungen", "No current warnings"],
  ["Remote-fähig konfiguriert", "Configured for remote access"], ["Debug-Setup prüfen", "Check debug setup"], ["Letzte Fehler", "Recent errors"], ["Keine Fehler oder Warnungen seit dem App-Start aufgezeichnet.", "No errors or warnings recorded since the app started."],
  ["In Zwischenablage kopieren", "Copy to clipboard"], ["Einträge anzeigen", "Show entries"], ["Fehlerliste kopiert", "Error list copied"], ["Debug-Token rotieren", "Rotate debug token"],
  ["Das aktuelle Debug-Token wird ersetzt. Externe Debug-Links mit altem Token funktionieren danach nicht mehr.", "The current debug token will be replaced. External debug links using the old token will stop working."],
  ["Token rotieren", "Rotate token"], ["Netzwerkmodus braucht mindestens eine IP oder CIDR in der Allowlist", "Network mode requires at least one IP address or CIDR in the allowlist"],
  ["Ferndiagnose aktiv", "Remote diagnostics active"], ["Ferndiagnose konfiguriert", "Remote diagnostics configured"], ["Ferndiagnose deaktiviert", "Remote diagnostics disabled"], ["MCP-Fernzugriff …", "MCP remote access …"],
  ["Neues Token - alter Verbindungscode ist ungueltig", "New token - old connection code is invalid"], ["Verbindungscode kopiert", "Connection code copied"], ["Kopieren fehlgeschlagen", "Copy failed"],
  ["Queue löschen", "Delete queue"], ["Wirklich alle Einträge aus der Queue löschen?", "Delete all entries from the queue?"], ["Alles löschen", "Delete all"], ["Session-Statistik zurückgesetzt", "Session statistics reset"],
  ["Gesamt-Downloadstatistik zurückgesetzt", "Total download statistics reset"], ["Hoster-Domain eingeben:", "Enter hoster domain:"], ["Test-Nachricht gesendet", "Test message sent"], ["Test fehlgeschlagen", "Test failed"],
  ["Login / E-Mail", "Login / email"], ["Token / API-Key", "Token / API key"], ["Tageslimit (GB, optional)", "Daily limit (GB, optional)"], ["Kein Limit", "No limit"],
  ["Der Zähler wird täglich um 00:00 Uhr zurückgesetzt.", "The counter resets every day at 00:00."], ["Account erfolgreich geprüft", "Account checked successfully"], ["Für diesen Dienst ist keine direkte Statusprüfung verfügbar.", "Direct status checking is not available for this service."],
  ["Paket- und Linkstatus werden laufend aktualisiert. Auswahl, Reihenfolge und aktive Filter bleiben beim Ansichtswechsel erhalten.", "Package and link status are updated continuously. Selection, order and active filters remain in place when switching views."],
  ["Rohzeilen bleiben lokal in der gewählten Sammlung, bis sie über „An Downloads übergeben“ an die Queue gesendet werden. Strg+L öffnet den Linksammler, Strg+O lädt DLC-Dateien.", "Raw lines remain local in the selected collection until they are sent to the queue using “Send to downloads”. Ctrl+L opens the link collector, Ctrl+O loads DLC files."],
  ["Abgeschlossene und gelöschte Pakete bleiben hier durchsuchbar. Details zeigen Zielordner, Provider und gespeicherte Linkadressen.", "Completed and deleted packages remain searchable here. Details show the destination folder, provider and saved link addresses."],
  ["Für sieben und 30 Tage bleiben Kennzahlen leer, solange keine historischen Buckets gespeichert werden.", "Metrics remain empty for seven and 30 days while no historical buckets are stored."],
  ["Text mit Links analysieren", "Analyze text containing links"], ["Online-Schlüssel exportieren", "Export online key"], ["Online-Schlüssel importieren", "Import online key"], ["Logs öffnen", "Open logs"],
  ["Support-Bundle exportieren", "Export support bundle"], ["Support-Trace deaktivieren", "Disable support trace"], ["Support-Trace aktivieren", "Enable support trace"], ["Letzte Fehler anzeigen", "Show recent errors"],
  ["Einträge:", "Entries:"], ["Ausgewählt:", "Selected:"], ["Online-Schlüssel", "Online key"],
  ["Dieser Schlüssel stellt deine Einstellungen inklusive gespeicherter Zugangsdaten und hinterlegter Proxy-Liste wieder her. Bewahre ihn wie ein Passwort auf. Eine verschlüsselte Schlüsselkopie ermöglicht dem Betreiber, den Schlüssel und damit die Sicherung wiederherzustellen.", "This key restores your settings, including saved credentials and the configured proxy list. Keep it as secure as a password. An encrypted copy allows the operator to recover the key and access the backup."],
  ["Füge den vollständigen MDD2-Schlüssel ein. Einstellungen und eine enthaltene Proxy-Liste werden durch die gespeicherte Version ersetzt.", "Paste the complete MDD2 key. Settings and any included proxy list will be replaced by the stored version."],
  ["Einstellungen und Proxy-Liste aus Online-Sicherung wiederhergestellt", "Settings and proxy list restored from online backup"],
  ["Einstellungen wiederhergestellt; Proxy-only wurde deaktiviert, weil die Online-Sicherung keine Proxy-Liste enthält", "Settings restored; Proxy-only was disabled because the online backup contains no proxy list"],
  ["Einstellungen wiederhergestellt; Proxy-only bleibt aktiv. Die Online-Sicherung enthält keine Proxy-Liste. Hinterlege sie unter Einstellungen → Geschwindigkeit & Proxy.", "Settings restored; Proxy-only remains enabled. The online backup contains no proxy list. Add one under Settings → Speed & Proxy."],
  ["Online-Sicherung wird verschlüsselt und gespeichert …", "Online backup is being encrypted and saved …"], ["Online-Sicherungsschlüssel", "Online backup key"], ["Online-Sicherungsschlüssel eingeben", "Enter online backup key"], ["Wird geladen …", "Loading …"],
  ["Ermöglicht einer vertrauenswürdigen Support-Stelle den geschützten Lesezugriff auf Status, Logs und Fehler. Der Verbindungscode enthält das Zugriffstoken und ist wie ein Passwort zu behandeln.", "Allows a trusted support contact protected read access to status, logs and errors. The connection code contains the access token and must be treated like a password."],
  ["Oeffentliche Adresse (fuer den Verbindungscode)", "Public address (for the connection code)"], ["Allowlist - erlaubte IPs/CIDR (eine pro Zeile)", "Allowlist - permitted IPs/CIDRs (one per line)"],
  ["Pflicht im Netzwerkmodus. Nur diese Quell-IPs duerfen verbinden (zusaetzlich zum Token). Loopback ist immer erlaubt.", "Required in network mode. Only these source IPs may connect (in addition to the token). Loopback is always allowed."],
  ["Token neu (Code ungueltig machen)", "New token (invalidate code)"], ["Enthaelt das Zugriffstoken - wie ein Passwort behandeln. Token neu = alter Code wird sofort ungueltig.", "Contains the access token - treat it like a password. New token = old code becomes invalid immediately."],
  ["Möchtest Du wirklich diese Aufräumaktion(en) durchführen?", "Do you really want to perform these cleanup action(s)?"], ["Ausgewählte Links löschen", "Delete selected links"], ["Nicht mehr anzeigen", "Do not show again"],
  ["Paket bereits entpackt", "Package already extracted"], ["ist im Ziel bereits vorhanden.", "already exists at the destination."], ["Für alle weiteren Pakete dieselbe Auswahl verwenden", "Use the same selection for all remaining packages"],
  ["Entpacktes überspringen", "Skip extracted content"], ["Links, .dlc oder Export-Dateien hier ablegen", "Drop links, .dlc or export files here"], ["Account prüfen", "Check account"],
  ["Account aktivieren", "Enable account"], ["Account deaktivieren", "Disable account"], ["Ausgewählte Downloads starten", "Start selected downloads"], ["Alle Downloads starten", "Start all downloads"],
  ["Linkadressen anzeigen", "Show link addresses"], ["Paket exportieren", "Export package"], ["Log öffnen", "Open log"], ["Item-Log öffnen", "Open item log"], ["Jetzt entpacken", "Extract now"],
  ["API-Key Statistik", "API key statistics"], ["Status unbekannt", "Status unknown"], ["RG Links", "RG links"], ["Alle Namen kopiert", "All names copied"], ["Alle Namen kopieren", "Copy all names"],
  ["Alle Links kopiert", "All links copied"], ["Alle Links kopieren", "Copy all links"],
  ["nicht gesetzt", "not set"], ["Schätzwert", "Estimate"], ["ist verfügbar. Installierte Version:", "is available. Installed version:"],
  ["Real-Debrid Web-Login", "Real-Debrid web login"], ["Mega-Debrid Web-Login", "Mega-Debrid web login"], ["BestDebrid Web-Login", "BestDebrid web login"], ["AllDebrid Web-Login", "AllDebrid web login"],
  ["DDownload Login", "DDownload login"], ["Debrid-Link API", "Debrid-Link API"], ["LinkSnappy Web-Login", "LinkSnappy web login"],
  ["Tageslimit erreicht. Neue Links wechseln auf den nächsten Hoster.", "Daily limit reached. New links will switch to the next hoster."], ["Mega-Debrid: Bitte Login und Passwort eintragen.", "Mega-Debrid: Enter a login and password."],
  ["Dieser Mega-Debrid-Account ist bereits vorhanden.", "This Mega-Debrid account already exists."], ["Debrid-Link: Bitte genau einen API-Key eintragen.", "Debrid-Link: Enter exactly one API key."],
  ["Proxy-only ist aktiviert, aber es ist keine Proxy-Liste hinterlegt. Hinterlege sie unter Einstellungen → Geschwindigkeit & Proxy.", "Proxy-only is enabled, but no proxy list is configured. Add one under Settings → Speed & Proxy."],
  ["Proxy-only ist aktiviert, aber die hinterlegte Proxy-Liste kann nicht gelesen werden. Prüfe die Datei unter Einstellungen → Geschwindigkeit & Proxy.", "Proxy-only is enabled, but the configured proxy list cannot be read. Check the file under Settings → Speed & Proxy."],
  ["Proxy-only ist aktiviert, aber die hinterlegte Proxy-Liste ist leer oder enthält keine gültigen HTTP-Proxys.", "Proxy-only is enabled, but the configured proxy list is empty or contains no valid HTTP proxies."],
  ["Proxy-only ist aktiviert, aber der feste API-Proxy ist in der Liste nicht verfügbar. Prüfe den Listeneintrag unter Einstellungen → Geschwindigkeit & Proxy.", "Proxy-only is enabled, but the fixed API proxy is not available in the list. Check the list entry under Settings → Speed & Proxy."],
  ["Die Account-Prüfung über den festen API-Proxy ist fehlgeschlagen. Prüfe unter Einstellungen → Geschwindigkeit & Proxy den Proxy-Zugang und beim Proxy-Anbieter die Freigabe deiner aktuellen IP.", "The account check through the fixed API proxy failed. Check the proxy configuration under Settings → Speed & Proxy and allow your current IP with your proxy provider."],
  ["Proxy-only ist aktiviert, aber der feste API-Proxy ist nicht erreichbar oder lehnt die Verbindung ab. Prüfe den Proxy unter Einstellungen → Geschwindigkeit & Proxy.", "Proxy-only is enabled, but the fixed API proxy is unreachable or refuses the connection. Check the proxy under Settings → Speed & Proxy."],
  ["Die Prüfung hat nicht genau den neuen Account bestätigt.", "The check did not confirm exactly the new account."], ["Nur lokal gebunden", "Bound locally only"], ["(nur lokal)", "(local only)"], ["Nur lokal", "Local only"],
  ["Bindet nur an 127.0.0.1. Fernzugriff nur ueber einen Tunnel (z.B. Tailscale/SSH) - die sicherste Variante.", "Binds only to 127.0.0.1. Remote access only through a tunnel (such as Tailscale/SSH) - the safest option."],
  ["Bindet an 0.0.0.0. Erreichbar im Netzwerk, erfordert eine Allowlist. Nur in vertrauenswuerdigen Netzen/VPN nutzen.", "Binds to 0.0.0.0. Reachable on the network and requires an allowlist. Use only on trusted networks or VPNs."],
  ["127.0.0.1 oder Tunnel-Adresse", "127.0.0.1 or tunnel address"], ["Server-IP oder DNS-Name", "Server IP or DNS name"], ["löschen ?", "delete?"], ["Link(s) verbleiben!", "link(s) remaining!"],
  ["Bei \"überspringen\" wird nur das erneute Entpacken übersprungen - offene Downloads bleiben in der Queue.", "With \"skip\", only repeated extraction is skipped - open downloads remain in the queue."],
  ["überschreiben", "overwrite"], ["überspringen", "skip"], ["Priorität >", "Priority >"], ["Keys · Heute:", "Keys · Today:"], ["· Rapidgator-Quota wird geladen (", "· Loading RapidGator quota ("],
  ["· API-Quota konnte nicht geladen werden", "· API quota could not be loaded"], ["Name kopiert", "Name copied"], ["Link kopiert", "Link copied"],
  ["Download-Ziel", "Download destination"], ["Support-Logs:", "Support logs:"], ["Session-Logs", "Session logs"], ["Paket-Logs", "Package logs"], ["Support-Bundle:", "Support bundle:"], ["Warnungen:", "Warnings:"],
  ["Web-Login", "Web login"], ["API-Token", "API token"], ["erfolgreich", "successful"], ["Unbekannt", "Unknown"], ["Abgebrochen", "Cancelled"], ["Passwort", "Password"],
  ["Sicherung", "Backup"], ["Session-Log", "Session log"], ["Remote-Support", "Remote support"], ["Kopieren", "Copy"], ["Klicken zum Kopieren", "Click to copy"], ["Verbindungscode", "Connection code"], ["deaktiviert", "disabled"]
] as const;

const deToEn = new Map<string, string>(pairs);
const enToDe = new Map<string, string>(pairs.map(([de, en]) => [en, de]));
const attributes = ["aria-label", "placeholder", "title"] as const;
const prefixedPairs = [
  ["Status: ", "Status: "], ["Debug-Server aktiv: ", "Debug server active: "], ["Runtime-Ordner: ", "Runtime folder: "], ["Token-Datei: ", "Token file: "], ["Support-Manifest: ", "Support manifest: "], ["Trace aktiv: ", "Trace active: "],
  ["Unbekannter Account-Typ: ", "Unknown account type: "], ["Update-Download: ", "Update download: "], ["Update: ", "Update: "], ["Warnungen: ", "Warnings: "], ["Debug-Token rotiert: ", "Debug token rotated: "],
  ["AllDebrid Status fehlgeschlagen: ", "AllDebrid status failed: "], ["Debrid-Link Quota fehlgeschlagen: ", "Debrid-Link quota failed: "], ["Snapshot konnte nicht geladen werden: ", "Snapshot could not be loaded: "],
  ["Update-Check fehlgeschlagen: ", "Update check failed: "], ["Update-Fehler: ", "Update error: "], ["Auto-Update fehlgeschlagen: ", "Automatic update failed: "],
  ["Einstellungen konnten nicht gespeichert werden: ", "Settings could not be saved: "], ["Real-Debrid Login fehlgeschlagen: ", "Real-Debrid login failed: "], ["AllDebrid Login fehlgeschlagen: ", "AllDebrid login failed: "],
  ["BestDebrid Cookie-Import fehlgeschlagen: ", "BestDebrid cookie import failed: "], ["Account-Check fehlgeschlagen: ", "Account check failed: "], ["Prüfung fehlgeschlagen: ", "Check failed: "],
  ["Account konnte nicht gespeichert werden: ", "Account could not be saved: "], ["Reset fehlgeschlagen: ", "Reset failed: "], ["Umschalten fehlgeschlagen: ", "Toggle failed: "],
  ["Entfernen fehlgeschlagen: ", "Removal failed: "], ["Account konnte nicht entfernt werden: ", "Account could not be removed: "], ["Accounts konnten nicht umgeschaltet werden: ", "Accounts could not be toggled: "],
  ["Fehler beim Hinzufügen: ", "Error while adding: "], ["Fehler beim DLC-Import: ", "DLC import error: "], ["Export fehlgeschlagen: ", "Export failed: "], ["Fehler bei Drag-and-Drop: ", "Drag-and-drop error: "],
  ["Import fehlgeschlagen: ", "Import failed: "], ["Fehler: ", "Error: "], ["Sortierung fehlgeschlagen: ", "Sorting failed: "], ["Umbenennen fehlgeschlagen: ", "Rename failed: "],
  ["Paket-Löschung fehlgeschlagen: ", "Package deletion failed: "], ["Paket-Umschalten fehlgeschlagen: ", "Package toggle failed: "], ["Sicherung fehlgeschlagen: ", "Backup failed: "],
  ["Sicherung laden fehlgeschlagen: ", "Loading backup failed: "], ["Support-Bundle fehlgeschlagen: ", "Support bundle failed: "], ["Support-Trace fehlgeschlagen: ", "Support trace failed: "],
  ["Debug-Setup-Check fehlgeschlagen: ", "Debug setup check failed: "], ["Fehler-Ansicht fehlgeschlagen: ", "Error view failed: "], ["Token-Rotation fehlgeschlagen: ", "Token rotation failed: "],
  ["Ferndiagnose-Status fehlgeschlagen: ", "Remote diagnostics status failed: "], ["Aktivieren fehlgeschlagen: ", "Enabling failed: "], ["Deaktivieren fehlgeschlagen: ", "Disabling failed: "],
  ["Session-Reset fehlgeschlagen: ", "Session reset failed: "], ["Download-Reset fehlgeschlagen: ", "Download reset failed: "], ["Zeitplan konnte nicht aktiviert werden: ", "Schedule could not be activated: "], ["Zeitplan konnte nicht abgebrochen werden: ", "Schedule could not be cancelled: "], ["Zeitplan konnte nicht abgeglichen werden: ", "Schedule could not be reconciled: "],
  ["Metadatenprüfung fehlgeschlagen: ", "Metadata check failed: "], ["Linksammler konnte nicht gespeichert werden: ", "Link collector could not be saved: "], ["Linksammler konnte nicht wiederhergestellt werden: ", "Link collector could not be restored: "], ["Links konnten nicht vorbereitet werden: ", "Links could not be prepared: "], ["Übergabe fehlgeschlagen: ", "Transfer failed: "],
  ["Start fehlgeschlagen: ", "Start failed: "], ["Pause fehlgeschlagen: ", "Pause failed: "]
] as const;
const dePrefixToEn = new Map<string, string>(prefixedPairs);
const enPrefixToDe = new Map<string, string>(prefixedPairs.map(([de, en]) => [en, de]));
const TRANSLATION_CACHE_LIMIT = 4096;
const translationCacheByLang: Record<AppLanguage, Map<string, string>> = {
  de: new Map(),
  en: new Map()
};

export function normalizeLanguage(value: unknown): AppLanguage {
  return value === "de" ? "de" : "en";
}

function germanNumberToEnglish(value: string): string {
  const [integer, fraction] = value.split(",");
  const grouped = integer.replace(/\./g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

function englishNumberToGerman(value: string): string {
  const [integer, fraction] = value.split(".");
  const grouped = integer.replace(/,/g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

function formatGermanInteger(value: string): string {
  return value.replace(/[.,]/g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function translateDynamic(value: string, language: AppLanguage): string {
  const hasSpace = value.includes(" ");
  if (!hasSpace) {
    if (language === "en") {
      if (/^\d{1,3}(?:\.\d{3})+$/.test(value)) return value.replace(/\./g, ",");
      if (value.startsWith("fehlgeschlagen")) return `failed${value.slice(14)}`;
    } else {
      if (/^\d{1,3}(?:,\d{3})+$/.test(value)) return value.replace(/,/g, ".");
      if (value.startsWith("failed")) return `fehlgeschlagen${value.slice(6)}`;
    }
    return value;
  }
  const firstChar = value.charCodeAt(0);
  if (firstChar >= 48 && firstChar <= 57) {
    if (/^\d[\d.,]* (?:B|KB|MB|GB|TB|PB) \/ \d[\d.,]* (?:B|KB|MB|GB|TB|PB)$/.test(value)) return value;
    if (/^\d{2}\.\d{2}\.\d{4} - \d{2}:\d{2}$/.test(value)) return value;
  }
  if (value.startsWith("Error: ")) return `Error: ${translateUiText(value.slice(7), language)}`;
  const colonIndex = value.indexOf(": ");
  if (colonIndex > 0) {
    if (language === "en") {
      const statisticsStatus = value.match(/^(Daten|Dateien|Erfolg|Fehler|Provider|Accounts): ((?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?(?: (?:B|KB|MB|GB|TB|PB)(?:\/s)?| %)?$)/);
      if (statisticsStatus) {
        const labels: Record<string, string> = { Daten: "Data", Dateien: "Files", Erfolg: "Success", Fehler: "Errors", Provider: "Providers", Accounts: "Accounts" };
        return `${labels[statisticsStatus[1]]}: ${translateUiText(statisticsStatus[2], language)}`;
      }
    } else {
      const statisticsStatus = value.match(/^(Data|Files|Success|Errors|Providers|Accounts): ((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?: (?:B|KB|MB|GB|TB|PB)(?:\/s)?| %)?$)/);
      if (statisticsStatus) {
        const labels: Record<string, string> = { Data: "Daten", Files: "Dateien", Success: "Erfolg", Errors: "Fehler", Providers: "Provider", Accounts: "Accounts" };
        return `${labels[statisticsStatus[1]]}: ${translateUiText(statisticsStatus[2], language)}`;
      }
    }
    const prefix = value.slice(0, colonIndex + 2);
    const mappedPrefix = (language === "en" ? dePrefixToEn : enPrefixToDe).get(prefix);
    if (mappedPrefix !== undefined) {
      const suffix = value.slice(prefix.length);
      return `${mappedPrefix}${suffix ? translateUiText(suffix, language) : ""}`;
    }
  }
  if (language === "de") {
    const germanCountAction = value.match(/^(Ausgewählte Downloads starten|Ausgewählte Pakete exportieren|Ausgewählte Dateien exportieren|Ausgewählte Dateien entfernen|Zurücksetzen|überspringen|Ausgewählte entfernen) \(([\d.,]+)\)$/);
    if (germanCountAction) return `${germanCountAction[1]} (${formatGermanInteger(germanCountAction[2])})`;
    const germanToggleAll = value.match(/^Alle ([\d.,]+) umschalten$/);
    if (germanToggleAll) return `Alle ${formatGermanInteger(germanToggleAll[1])} umschalten`;
  }
  if (language === "en") {
    const englishMeasurement = value.match(/^(?:\d{1,3}(?:,\d{3})+|\d{1,3})(?:\.\d{1,2})? (?:B|KB|MB|GB|TB|PB)(?:\/s)?$/);
    if (englishMeasurement) return value;
    const englishPercentage = value.match(/^(?:\d{1,3}(?:,\d{3})+|\d{1,3})(?:\.\d{1,2})? %$/);
    if (englishPercentage) return value;
    const measurement = value.match(/^((?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?) (B|KB|MB|GB|TB|PB)(\/s)?$/);
    if (measurement) return `${germanNumberToEnglish(measurement[1])} ${measurement[2]}${measurement[3] ?? ""}`;
    const percentage = value.match(/^((?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?) %$/);
    if (percentage) return `${germanNumberToEnglish(percentage[1])} %`;
    const recordedDays = value.match(/^(Letzte sieben Tage|Letzte 30 Tage): (\d+) (erfasster Tag wird|erfasste Tage werden) bis heute zusammengefasst\.$/);
    if (recordedDays) return `${recordedDays[1] === "Letzte sieben Tage" ? "Last seven days" : "Last 30 days"}: ${recordedDays[2]} recorded ${recordedDays[3] === "erfasster Tag wird" ? "day is" : "days are"} summarized through today.`;
    const statisticsOutcome = value.match(/^([\d.,]+) fertig · ([\d.,]+) Fehler$/);
    if (statisticsOutcome) return `${germanNumberToEnglish(statisticsOutcome[1])} completed · ${germanNumberToEnglish(statisticsOutcome[2])} errors`;
    const historyParts = value.match(/^([\d.,]+) Parts$/);
    if (historyParts) return `${germanNumberToEnglish(historyParts[1])} parts`;
    const selectedDownloadsStart = value.match(/^Ausgewählte Downloads starten \(([\d.,]+)\)$/);
    if (selectedDownloadsStart) return `Start selected downloads (${germanNumberToEnglish(selectedDownloadsStart[1])})`;
    const selectedFilesRemove = value.match(/^Ausgewählte Dateien entfernen \(([\d.,]+)\)$/);
    if (selectedFilesRemove) return `Remove selected files (${germanNumberToEnglish(selectedFilesRemove[1])})`;
    const resetCount = value.match(/^Zurücksetzen \(([\d.,]+)\)$/);
    if (resetCount) return `Reset (${germanNumberToEnglish(resetCount[1])})`;
    const skipCount = value.match(/^überspringen \(([\d.,]+)\)$/);
    if (skipCount) return `skip (${germanNumberToEnglish(skipCount[1])})`;
    const collectorSelected = value.match(/^Auswahl übergeben \(([\d.,]+)\)$/);
    if (collectorSelected) return `Send selection (${collectorSelected[1].replace(/\./g, ",")})`;
    const collectorAll = value.match(/^Alle übergeben \(([\d.,]+)\)$/);
    if (collectorAll) return `Send all (${collectorAll[1].replace(/\./g, ",")})`;
    const collectorPackage = value.match(/^Paket (.+) auswählen$/);
    if (collectorPackage) return `Select package ${collectorPackage[1]}`;
    const collectorFiles = value.match(/^([\d.,]+) Dateien$/);
    if (collectorFiles) return `${collectorFiles[1].replace(/\./g, ",")} files`;
    const collectorAvailability = value.match(/^([\d.,]+)\/([\d.,]+) online$/);
    if (collectorAvailability) return `${collectorAvailability[1].replace(/\./g, ",")}/${collectorAvailability[2].replace(/\./g, ",")} online`;
    const collectorCapacity = value.match(/^Der Linksammler kann höchstens ([\d.,]+) (Pakete|Links) enthalten\.$/);
    if (collectorCapacity) return `The link collector can contain at most ${collectorCapacity[1].replace(/\./g, ",")} ${collectorCapacity[2] === "Pakete" ? "packages" : "links"}.`;
    const collectorImportCapacity = value.match(/^Der Queue-Export überschreitet das Collector-Limit von ([\d.,]+) (Paketen|Links)\.$/);
    if (collectorImportCapacity) return `The queue export exceeds the link collector limit of ${collectorImportCapacity[1].replace(/\./g, ",")} ${collectorImportCapacity[2] === "Paketen" ? "packages" : "links"}.`;
    const collectorCollected = value.match(/^([\d.,]+) Paket\(e\), ([\d.,]+) Link\(s\) gesammelt$/);
    if (collectorCollected) return `${collectorCollected[1].replace(/\./g, ",")} package(s), ${collectorCollected[2].replace(/\./g, ",")} link(s) collected`;
    const collectorDlcCollected = value.match(/^DLC gesammelt: ([\d.,]+) Paket\(e\), ([\d.,]+) Link\(s\)$/);
    if (collectorDlcCollected) return `DLC collected: ${collectorDlcCollected[1].replace(/\./g, ",")} package(s), ${collectorDlcCollected[2].replace(/\./g, ",")} link(s)`;
    const collectorPartialTransfer = value.match(/^([\d.,]+) von ([\d.,]+) Link\(s\) übergeben; Sammlung bleibt erhalten$/);
    if (collectorPartialTransfer) return `${collectorPartialTransfer[1].replace(/\./g, ",")} of ${collectorPartialTransfer[2].replace(/\./g, ",")} link(s) transferred; collection remains`;
    const collectorTransferred = value.match(/^([\d.,]+) Paket\(e\), ([\d.,]+) Link\(s\) übergeben$/);
    if (collectorTransferred) return `${collectorTransferred[1].replace(/\./g, ",")} package(s), ${collectorTransferred[2].replace(/\./g, ",")} link(s) transferred`;
    const update = value.match(/^(.+) ist verfügbar\. Installierte Version: (.+)\.$/);
    if (update) return `${update[1]} is available. Installed version: ${update[2]}.`;
    const pagination = value.match(/^([\d.,]+\s*[–-]\s*[\d.,]+) von ([\d.,]+)$/);
    if (pagination) return `${pagination[1]} of ${pagination[2]}`;
    const schedule = value.match(/^Zeitregel (\d+)$/);
    if (schedule) return `Schedule rule ${schedule[1]}`;
    const scheduled = value.match(/^Geplant: (.+)$/);
    if (scheduled) return `Scheduled: ${scheduled[1].replace(/^Heute\b/, "Today")}`;
    const cancelled = value.match(/^(\d+) abgebrochen$/);
    if (cancelled) return `${cancelled[1]} cancelled`;
    const labelledCount = value.match(/^(Pakete|Links|Einträge|Sichtbar|Ausgewählt): ([\d.,]+)$/);
    if (labelledCount) return `${({ Pakete: "Packages", Links: "Links", Einträge: "Entries", Sichtbar: "Visible", Ausgewählt: "Selected" } as Record<string, string>)[labelledCount[1]]}: ${labelledCount[2].replace(/\./g, ",")}`;
    const perPage = value.match(/^(\d+) pro Seite$/);
    if (perPage) return `${perPage[1]} per page`;
    const pageStatus = value.match(/^Seite ([\d.,\s]+) von ([\d.,\s]+)$/);
    if (pageStatus) return `Page ${pageStatus[1]} of ${pageStatus[2]}`;
    const filter = value.match(/^(Alle|Aktiv|Wartend|Pausiert|Fertig|Fehler) (\d+)$/);
    if (filter) return `${deToEn.get(filter[1]) ?? filter[1]} ${filter[2]}`;
    const runtimeAvailability = value.match(/^(\d+) von (\d+) verfügbar$/);
    if (runtimeAvailability) return `${runtimeAvailability[1]} of ${runtimeAvailability[2]} available`;
    const runtimeAgo = value.match(/^vor (\d+) (Min|Std)\.$/);
    if (runtimeAgo) return `${runtimeAgo[1]} ${runtimeAgo[2] === "Min" ? "min" : "hr"} ago`;
    const runtimeCooldown = value.match(/^(.+) · (\d+) (Sek|Min|Std)\.$/);
    if (runtimeCooldown) {
      const reason = deToEn.get(runtimeCooldown[1]) ?? runtimeCooldown[1];
      const unit = runtimeCooldown[3] === "Sek" ? "sec" : runtimeCooldown[3] === "Min" ? "min" : "hr";
      return `${reason} · ${runtimeCooldown[2]} ${unit}`;
    }
    const remaining = value.match(/^(.+) von (.+) übrig$/);
    if (remaining) return `${remaining[1]} of ${remaining[2]} remaining`;
    const unknownRemaining = value.match(/^Noch unbekannte Dateigrößen: (\d+)\. Die tatsächliche Restmenge kann höher sein\.$/);
    if (unknownRemaining) return `Unknown file sizes: ${unknownRemaining[1]}. The actual remaining amount may be higher.`;
    const actionsFor = value.match(/^Aktionen für (.+)$/);
    if (actionsFor) return `Actions for ${actionsFor[1]}`;
    const assignment = value.match(/^(.+) Zuordnung entfernen$/);
    if (assignment) return `Remove ${assignment[1]} assignment`;
    const providerFor = value.match(/^Provider für (.+)$/);
    if (providerFor) return `Provider for ${providerFor[1]}`;
    const credentialsFor = value.match(/^Zugangsdaten für (.+)$/);
    if (credentialsFor) return `Credentials for ${credentialsFor[1]}`;
    const move = value.match(/^(.+) nach (oben|unten)$/);
    if (move) return `Move ${move[1]} ${move[2] === "oben" ? "up" : "down"}`;
    const audio = value.match(/^Tonspur: (.+)$/);
    if (audio) return `Audio track: ${audio[1].replace(/ohne DE-Tag/g, "without DE tag").replace(/ffmpeg fehlt/g, "ffmpeg missing").replace(/(\d+) Fehler/g, "$1 errors")}`;
    const result = value.match(/^(\d+\/\d+) fertig(.*)$/);
    if (result) return `${result[1]} completed${result[2].replace(/(\d+) Fehler/g, "$1 errors").replace(/(\d+) abgebrochen/g, "$1 cancelled")}`;
    const extracting = value.match(/^Entpacken (\d+%)$/);
    if (extracting) return `Extracting ${extracting[1]}`;
    const finalizing = value.match(/^Finalisieren - (\d+%)$/);
    if (finalizing) return `Finalizing - ${finalizing[1]}`;
    const audioCleanup = value.match(/^Tonspur-Bereinigung (\d+\/\d+)$/);
    if (audioCleanup) return `Audio track cleanup ${audioCleanup[1]}`;
    const proxyConnections = value.match(/^Dieses Gesamtlimit wird fair zwischen allen gleichzeitigen Segmentdownloads geteilt\. Bei (\d+) aktiven Downloads laufen zusammen höchstens (\d+) Segmentverbindungen; 32 ist der Standardwert, 200 das Maximum\. Langsame und ausgefallene Proxys werden automatisch zurückgestuft\. Kleine Dateien und Teil-Downloads laufen über den festen API-Proxy\.$/);
    if (proxyConnections) return `This total limit is shared fairly between all simultaneous segment downloads. With ${proxyConnections[1]} active downloads, at most ${proxyConnections[2]} segment connections run in total; 32 is the default, 200 the maximum. Slow and failed proxies are demoted automatically. Small files and partial downloads go through the fixed API proxy.`;
    const checkedUntil = value.match(/^Account geprüft — (.+) bis (.+)$/);
    if (checkedUntil) return `Account checked — ${checkedUntil[1]} until ${checkedUntil[2]}`;
    const checked = value.match(/^Account geprüft — (.+)$/);
    if (checked) return `Account checked — ${checked[1]}`;
    const invalid = value.match(/^Account ungültig — (.+)$/);
    if (invalid) return `Invalid account — ${invalid[1]}`;
    const queueLinks = value.match(/^(\d+) Link\(s\) zur Queue hinzugefügt$/);
    if (queueLinks) return `${queueLinks[1]} link(s) added to the queue`;
    const packagesAndLinks = value.match(/^(\d+) Paket\(e\), (\d+) Link\(s\) (hinzugefügt|importiert|exportiert)$/);
    if (packagesAndLinks) return `${packagesAndLinks[1]} package(s), ${packagesAndLinks[2]} link(s) ${{ hinzugefügt: "added", importiert: "imported", exportiert: "exported" }[packagesAndLinks[3] as "hinzugefügt" | "importiert" | "exportiert"]}`;
    const selected = value.match(/^(\d+) ausgewählt$/);
    if (selected) return `${selected[1]} selected`;
    const ago = value.match(/^vor (\d+) (Min|Std|Tag(?:en)?)$/);
    if (ago) return `${ago[1]} ${ago[2] === "Min" ? "min" : ago[2] === "Std" ? "hr" : ago[2].startsWith("Tag") ? "day" : ago[2]} ago`;
    const validation = value.match(/^(.+): (Mindestens einen Account hinzufügen|Bitte Zugangstoken eintragen|Bitte Login oder E-Mail eintragen|Bitte Passwort eintragen|Tageslimit muss eine Zahl >= 0 sein|Bitte mindestens einen gültigen API-Key eintragen)\.$/);
    if (validation) {
      const messages: Record<string, string> = {
        "Mindestens einen Account hinzufügen": "Add at least one account",
        "Bitte Zugangstoken eintragen": "Enter an access token",
        "Bitte Login oder E-Mail eintragen": "Enter a login or email address",
        "Bitte Passwort eintragen": "Enter a password",
        "Tageslimit muss eine Zahl >= 0 sein": "The daily limit must be a number >= 0",
        "Bitte mindestens einen gültigen API-Key eintragen": "Enter at least one valid API key"
      };
      return `${validation[1]}: ${messages[validation[2]]}.`;
    }
    const clipboard = value.match(/^Zwischenablage: (\d+) Link\(s\) erkannt$/);
    if (clipboard) return `Clipboard: ${clipboard[1]} link(s) detected`;
    const disabledKeys = value.match(/^(\d+\/\d+) API-Keys deaktiviert\.$/);
    if (disabledKeys) return `${disabledKeys[1]} API keys disabled.`;
    const accountCheck = value.match(/^Account-Check: (\d+\/\d+) Login gültig, (\d+) mit Premium\.$/);
    if (accountCheck) return `Account check: ${accountCheck[1]} logins valid, ${accountCheck[2]} with premium.`;
    const scopedAccountCheck = value.match(/^(Aktive|Alle) Accounts: (\d+\/\d+) Login gültig, (\d+) mit Premium\.$/);
    if (scopedAccountCheck) return `${scopedAccountCheck[1] === "Aktive" ? "Active" : "All"} accounts: ${scopedAccountCheck[2]} logins valid, ${scopedAccountCheck[3]} with premium.`;
    const removeAccount = value.match(/^Soll (.+) wirklich aus der Accountliste entfernt werden\?$/);
    if (removeAccount) return `Remove ${removeAccount[1]} from the account list?`;
    const resolved = value.match(/^Konflikte gelöst: (\d+) überschrieben, (\d+) übersprungen$/);
    if (resolved) return `Conflicts resolved: ${resolved[1]} overwritten, ${resolved[2]} skipped`;
    const importedDlc = value.match(/^DLC importiert: (\d+) Paket\(e\), (\d+) Link\(s\)$/);
    if (importedDlc) return `DLC imported: ${importedDlc[1]} package(s), ${importedDlc[2]} link(s)`;
    const imported = value.match(/^(Importiert|Drag-and-Drop): (\d+) Paket\(e\), (\d+) Link\(s\)$/);
    if (imported) return `${imported[1] === "Importiert" ? "Imported" : "Drag and drop"}: ${imported[2]} package(s), ${imported[3]} link(s)`;
    const warnings = value.match(/^(\d+) Fehler, (\d+) Warnungen \(letzte (\d+)\)$/);
    if (warnings) return `${warnings[1]} errors, ${warnings[2]} warnings (latest ${warnings[3]})`;
    const capture = value.match(/^Links für (.+) lokal erfassen\.$/);
    if (capture) return `Capture links locally for ${capture[1]}.`;
    const collectorSelection = value.match(/^(.+) aus (.+), Zeile (\d+) auswählen$/);
    if (collectorSelection) return `Select ${collectorSelection[1]} from ${collectorSelection[2]}, line ${collectorSelection[3]}`;
    const copy = value.match(/^([\s\S]+?)\s+Klicken zum Kopieren$/);
    if (copy) return `Click to copy ${copy[1]}`;
    const cancelledPart = value.match(/^· (\d+) abgebrochen$/);
    if (cancelledPart) return `· ${cancelledPart[1]} cancelled`;
    const quotaUnknown = value.match(/^(.+): unbekannt \((.+)\)$/);
    if (quotaUnknown) return `${quotaUnknown[1]}: unknown (${quotaUnknown[2]})`;
    const quota = value.match(/^(.+): (.+) frei von (.+) \((.+)% frei\) \| (.+)$/);
    if (quota) return `${quota[1]}: ${quota[2]} free of ${quota[3]} (${quota[4]}% free) | ${quota[5]}`;
    const namedLimit = value.match(/^(.+): (.+) Limit muss eine Zahl >= 0 sein\.$/);
    if (namedLimit) return `${namedLimit[1]}: ${namedLimit[2]} limit must be a number >= 0.`;
    const dailyBlocked = value.match(/^Tageslimit erreicht, bis zum Tagesreset gesperrt(.*)$/);
    if (dailyBlocked) return `Daily limit reached, blocked until the daily reset${dailyBlocked[1]}`;
    const failed = value.match(/^fehlgeschlagen(.*)$/);
    if (failed) return `failed${failed[1]}`;
    const timeout = value.match(/^Timeout\/Abbruch(.*) → nächster Account beim Retry$/);
    if (timeout) return `Timeout/cancellation${timeout[1]} → next account on retry`;
    const localLimit = value.match(/^Lokales Tageslimit erreicht \((.+) \/ (.+)\)\.$/);
    if (localLimit) return `Local daily limit reached (${localLimit[1]} / ${localLimit[2]}).`;
    const noUpdate = value.match(/^Kein Update verfügbar \(v(.+)\)$/);
    if (noUpdate) return `No update available (v${noUpdate[1]})`;
    const cookies = value.match(/^(\d+) BestDebrid-Cookies importiert$/);
    if (cookies) return `${cookies[1]} BestDebrid cookies imported`;
    const saved = value.match(/^(.+) gespeichert$/);
    if (saved) return `${saved[1]} saved`;
    const removeMega = value.match(/^Soll der Mega-Debrid-Account (.+) wirklich entfernt werden\?$/);
    if (removeMega) return `Remove the Mega-Debrid account ${removeMega[1]}?`;
    const removeKey = value.match(/^Soll der Debrid-Link-Key (.+) wirklich entfernt werden\?$/);
    if (removeKey) return `Remove the Debrid-Link key ${removeKey[1]}?`;
    const counterReset = value.match(/^(.+): Tageszähler zurückgesetzt$/);
    if (counterReset) return `${counterReset[1]}: Daily counter reset`;
    const actionFailed = value.match(/^(.+): (Reset|Umschalten|Aktion) fehlgeschlagen: (.+)$/);
    if (actionFailed) return `${actionFailed[1]}: ${{ Reset: "Reset", Umschalten: "Toggle", Aktion: "Action" }[actionFailed[2] as "Reset" | "Umschalten" | "Aktion"]} failed: ${actionFailed[3]}`;
    const toggleFailed = value.match(/^(.+) konnte nicht umgeschaltet werden: (.+)$/);
    if (toggleFailed) return `${toggleFailed[1]} could not be toggled: ${toggleFailed[2]}`;
    const historyQuestion = value.match(/^(\d+) Einträge aus dem Verlauf entfernen\?$/);
    if (historyQuestion) return `Remove ${historyQuestion[1]} entries from history?`;
    const historyRemoved = value.match(/^(\d+) Verlaufseinträge entfernt$/);
    if (historyRemoved) return `${historyRemoved[1]} history entries removed`;
    const packageCount = value.match(/^(\d+) Paket\(e\)$/);
    if (packageCount) return `${packageCount[1]} package(s)`;
    const linkCount = value.match(/^(\d+) Link\(s\)$/);
    if (linkCount) return `${linkCount[1]} link(s)`;
    const exportSelected = value.match(/^Ausgewählte (Pakete|Dateien) exportieren \(([\d.,]+)\)$/);
    if (exportSelected) return `Export selected ${exportSelected[1] === "Pakete" ? "packages" : "files"} (${germanNumberToEnglish(exportSelected[2])})`;
    const toggleAll = value.match(/^Alle ([\d.,]+) umschalten$/);
    if (toggleAll) return `Toggle all ${germanNumberToEnglish(toggleAll[1])}`;
    const removeSelected = value.match(/^Ausgewählte entfernen \(([\d.,]+)\)$/);
    if (removeSelected) return `Remove selected (${germanNumberToEnglish(removeSelected[1])})`;
    const removeCollection = value.match(/^Soll die Sammlung (.+) mit (\d+) Link\(s\) wirklich entfernt werden\?$/);
    if (removeCollection) return `Do you really want to remove collection ${removeCollection[1]} with ${removeCollection[2]} link(s)?`;
    const removeEmptyCollection = value.match(/^Soll die leere Sammlung (.+) wirklich entfernt werden\?$/);
    if (removeEmptyCollection) return `Do you really want to remove the empty collection ${removeEmptyCollection[1]}?`;
    const copyTitle = value.match(/^([\s\S]+?)\s+Klicken zum Kopieren$/);
    if (copyTitle) return `Click to copy ${copyTitle[1]}`;
    const moveColumnDirection = value.match(/^(.+) nach (links|rechts) verschieben$/);
    if (moveColumnDirection) return `Move ${deToEn.get(moveColumnDirection[1]) ?? moveColumnDirection[1]} ${moveColumnDirection[2] === "links" ? "left" : "right"}`;
    const moveColumn = value.match(/^(.+) verschieben$/);
    if (moveColumn) return `Move ${deToEn.get(moveColumn[1]) ?? moveColumn[1]}`;
    const copied = value.match(/^(.+) kopiert$/);
    if (copied) return `${copied[1]} copied`;
    const suffixes: Array<[RegExp, string]> = [
      [/^(.+) auswählen$/, "Select $1"], [/^(.+) einklappen$/, "Collapse $1"], [/^(.+) ausklappen$/, "Expand $1"],
      [/^(.+) aktivieren$/, "Enable $1"], [/^(.+) deaktivieren$/, "Disable $1"], [/^(.+) Aktionen$/, "$1 actions"], [/^(.+) entfernen$/, "Remove $1"], [/^(.+) kopieren$/, "Copy $1"]
    ];
    for (const [pattern, replacement] of suffixes) if (pattern.test(value)) return value.replace(pattern, replacement);
    return value
      .replace(/Automatisch entpacken/g, "Extract automatically")
      .replace(/Wartet auf Wiederholung/g, "Waiting to retry")
      .replace(/Fehlgeschlagen nach (\d+) Versuchen/g, "Failed after $1 attempts")
      .replace(/(\d+) Fehler/g, "$1 errors");
  } else {
    const groupedInteger = value.match(/^\d{1,3}(?:,\d{3})+$/);
    if (groupedInteger) return value.replace(/,/g, ".");
    const germanMeasurement = value.match(/^(?:\d{1,3}(?:\.\d{3})+|\d{1,3})(?:,\d{1,2})? (?:B|KB|MB|GB|TB|PB)(?:\/s)?$/);
    if (germanMeasurement) return value;
    const germanPercentage = value.match(/^(?:\d{1,3}(?:\.\d{3})+|\d{1,3})(?:,\d{1,2})? %$/);
    if (germanPercentage) return value;
    const measurement = value.match(/^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?) (B|KB|MB|GB|TB|PB)(\/s)?$/);
    if (measurement) return `${englishNumberToGerman(measurement[1])} ${measurement[2]}${measurement[3] ?? ""}`;
    const percentage = value.match(/^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?) %$/);
    if (percentage) return `${englishNumberToGerman(percentage[1])} %`;
    const recordedDays = value.match(/^(Last seven days|Last 30 days): (\d+) recorded (day is|days are) summarized through today\.$/);
    if (recordedDays) return `${recordedDays[1] === "Last seven days" ? "Letzte sieben Tage" : "Letzte 30 Tage"}: ${recordedDays[2]} ${recordedDays[3] === "day is" ? "erfasster Tag wird" : "erfasste Tage werden"} bis heute zusammengefasst.`;
    const statisticsOutcome = value.match(/^([\d.,]+) completed · ([\d.,]+) errors$/);
    if (statisticsOutcome) return `${englishNumberToGerman(statisticsOutcome[1])} fertig · ${englishNumberToGerman(statisticsOutcome[2])} Fehler`;
    const historyParts = value.match(/^([\d.,]+) parts$/);
    if (historyParts) return `${englishNumberToGerman(historyParts[1])} Parts`;
    const selectedDownloadsStart = value.match(/^Start selected downloads \(([\d.,]+)\)$/);
    if (selectedDownloadsStart) return `Ausgewählte Downloads starten (${englishNumberToGerman(selectedDownloadsStart[1])})`;
    const selectedFilesRemove = value.match(/^Remove selected files \(([\d.,]+)\)$/);
    if (selectedFilesRemove) return `Ausgewählte Dateien entfernen (${englishNumberToGerman(selectedFilesRemove[1])})`;
    const resetCount = value.match(/^Reset \(([\d.,]+)\)$/);
    if (resetCount) return `Zurücksetzen (${englishNumberToGerman(resetCount[1])})`;
    const skipCount = value.match(/^skip \(([\d.,]+)\)$/);
    if (skipCount) return `überspringen (${englishNumberToGerman(skipCount[1])})`;
    const collectorSelected = value.match(/^Send selection \(([\d.,]+)\)$/);
    if (collectorSelected) return `Auswahl übergeben (${collectorSelected[1].replace(/,/g, ".")})`;
    const collectorAll = value.match(/^Send all \(([\d.,]+)\)$/);
    if (collectorAll) return `Alle übergeben (${collectorAll[1].replace(/,/g, ".")})`;
    const collectorPackage = value.match(/^Select package (.+)$/);
    if (collectorPackage) return `Paket ${collectorPackage[1]} auswählen`;
    const collectorFiles = value.match(/^([\d.,]+) files$/);
    if (collectorFiles) return `${collectorFiles[1].replace(/,/g, ".")} Dateien`;
    const collectorAvailability = value.match(/^([\d.,]+)\/([\d.,]+) online$/);
    if (collectorAvailability) return `${collectorAvailability[1].replace(/,/g, ".")}/${collectorAvailability[2].replace(/,/g, ".")} online`;
    const collectorCapacity = value.match(/^The link collector can contain at most ([\d.,]+) (packages|links)\.$/);
    if (collectorCapacity) return `Der Linksammler kann höchstens ${collectorCapacity[1].replace(/,/g, ".")} ${collectorCapacity[2] === "packages" ? "Pakete" : "Links"} enthalten.`;
    const collectorImportCapacity = value.match(/^The queue export exceeds the link collector limit of ([\d.,]+) (packages|links)\.$/);
    if (collectorImportCapacity) return `Der Queue-Export überschreitet das Collector-Limit von ${collectorImportCapacity[1].replace(/,/g, ".")} ${collectorImportCapacity[2] === "packages" ? "Paketen" : "Links"}.`;
    const collectorCollected = value.match(/^([\d.,]+) package\(s\), ([\d.,]+) link\(s\) collected$/);
    if (collectorCollected) return `${collectorCollected[1].replace(/,/g, ".")} Paket(e), ${collectorCollected[2].replace(/,/g, ".")} Link(s) gesammelt`;
    const collectorDlcCollected = value.match(/^DLC collected: ([\d.,]+) package\(s\), ([\d.,]+) link\(s\)$/);
    if (collectorDlcCollected) return `DLC gesammelt: ${collectorDlcCollected[1].replace(/,/g, ".")} Paket(e), ${collectorDlcCollected[2].replace(/,/g, ".")} Link(s)`;
    const collectorPartialTransfer = value.match(/^([\d.,]+) of ([\d.,]+) link\(s\) transferred; collection remains$/);
    if (collectorPartialTransfer) return `${collectorPartialTransfer[1].replace(/,/g, ".")} von ${collectorPartialTransfer[2].replace(/,/g, ".")} Link(s) übergeben; Sammlung bleibt erhalten`;
    const collectorTransferred = value.match(/^([\d.,]+) package\(s\), ([\d.,]+) link\(s\) transferred$/);
    if (collectorTransferred) return `${collectorTransferred[1].replace(/,/g, ".")} Paket(e), ${collectorTransferred[2].replace(/,/g, ".")} Link(s) übergeben`;
    const update = value.match(/^(.+) is available\. Installed version: (.+)\.$/);
    if (update) return `${update[1]} ist verfügbar. Installierte Version: ${update[2]}.`;
    const pagination = value.match(/^([\d.,]+\s*[–-]\s*[\d.,]+) of ([\d.,]+)$/);
    if (pagination) return `${pagination[1]} von ${pagination[2]}`;
    const schedule = value.match(/^Schedule rule (\d+)$/);
    if (schedule) return `Zeitregel ${schedule[1]}`;
    const scheduled = value.match(/^Scheduled: (.+)$/);
    if (scheduled) return `Geplant: ${scheduled[1].replace(/^Today\b/, "Heute")}`;
    const cancelled = value.match(/^(\d+) cancelled$/);
    if (cancelled) return `${cancelled[1]} abgebrochen`;
    const labelledCount = value.match(/^(Packages|Links|Entries|Visible|Selected): ([\d.,]+)$/);
    if (labelledCount) return `${({ Packages: "Pakete", Links: "Links", Entries: "Einträge", Visible: "Sichtbar", Selected: "Ausgewählt" } as Record<string, string>)[labelledCount[1]]}: ${labelledCount[2].replace(/,/g, ".")}`;
    const perPage = value.match(/^(\d+) per page$/);
    if (perPage) return `${perPage[1]} pro Seite`;
    const filter = value.match(/^(All|Active|Queued|Paused|Completed|Errors) (\d+)$/);
    if (filter) return `${enToDe.get(filter[1]) ?? filter[1]} ${filter[2]}`;
    const runtimeAvailability = value.match(/^(\d+) of (\d+) available$/);
    if (runtimeAvailability) return `${runtimeAvailability[1]} von ${runtimeAvailability[2]} verfügbar`;
    const runtimeAgo = value.match(/^(\d+) (min|hr) ago$/);
    if (runtimeAgo) return `vor ${runtimeAgo[1]} ${runtimeAgo[2] === "min" ? "Min" : "Std"}`;
    const runtimeCooldown = value.match(/^(.+) · (\d+) (sec|min|hr)$/);
    if (runtimeCooldown) {
      const reason = enToDe.get(runtimeCooldown[1]) ?? runtimeCooldown[1];
      const unit = runtimeCooldown[3] === "sec" ? "Sek" : runtimeCooldown[3] === "min" ? "Min" : "Std";
      return `${reason} · ${runtimeCooldown[2]} ${unit}.`;
    }
    const remaining = value.match(/^(.+) of (.+) remaining$/);
    if (remaining) return `${remaining[1]} von ${remaining[2]} übrig`;
    const unknownRemaining = value.match(/^Unknown file sizes: (\d+)\. The actual remaining amount may be higher\.$/);
    if (unknownRemaining) return `Noch unbekannte Dateigrößen: ${unknownRemaining[1]}. Die tatsächliche Restmenge kann höher sein.`;
    const actionsFor = value.match(/^Actions for (.+)$/);
    if (actionsFor) return `Aktionen für ${actionsFor[1]}`;
    const assignment = value.match(/^Remove (.+) assignment$/);
    if (assignment) return `${assignment[1]} Zuordnung entfernen`;
    const providerFor = value.match(/^Provider for (.+)$/);
    if (providerFor) return `Provider für ${providerFor[1]}`;
    const move = value.match(/^Move (.+) (up|down)$/);
    if (move) return `${move[1]} nach ${move[2] === "up" ? "oben" : "unten"}`;
    const audio = value.match(/^Audio track: (.+)$/);
    if (audio) return `Tonspur: ${audio[1].replace(/without DE tag/g, "ohne DE-Tag").replace(/ffmpeg missing/g, "ffmpeg fehlt").replace(/(\d+) errors/g, "$1 Fehler")}`;
    const result = value.match(/^(\d+\/\d+) completed(.*)$/);
    if (result) return `${result[1]} fertig${result[2].replace(/(\d+) errors/g, "$1 Fehler").replace(/(\d+) cancelled/g, "$1 abgebrochen")}`;
    const extracting = value.match(/^Extracting (\d+%)$/);
    if (extracting) return `Entpacken ${extracting[1]}`;
    const finalizing = value.match(/^Finalizing - (\d+%)$/);
    if (finalizing) return `Finalisieren - ${finalizing[1]}`;
    const audioCleanup = value.match(/^Audio track cleanup (\d+\/\d+)$/);
    if (audioCleanup) return `Tonspur-Bereinigung ${audioCleanup[1]}`;
    const proxyConnections = value.match(/^This total limit is shared fairly between all simultaneous segment downloads\. With (\d+) active downloads, at most (\d+) segment connections run in total; 32 is the default, 200 the maximum\. Slow and failed proxies are demoted automatically\. Small files and partial downloads go through the fixed API proxy\.$/);
    if (proxyConnections) return `Dieses Gesamtlimit wird fair zwischen allen gleichzeitigen Segmentdownloads geteilt. Bei ${proxyConnections[1]} aktiven Downloads laufen zusammen höchstens ${proxyConnections[2]} Segmentverbindungen; 32 ist der Standardwert, 200 das Maximum. Langsame und ausgefallene Proxys werden automatisch zurückgestuft. Kleine Dateien und Teil-Downloads laufen über den festen API-Proxy.`;
    const checkedUntil = value.match(/^Account checked — (.+) until (.+)$/);
    if (checkedUntil) return `Account geprüft — ${checkedUntil[1]} bis ${checkedUntil[2]}`;
    const credentialsFor = value.match(/^Credentials for (.+)$/);
    if (credentialsFor) return `Zugangsdaten für ${credentialsFor[1]}`;
    const checked = value.match(/^Account checked — (.+)$/);
    if (checked) return `Account geprüft — ${checked[1]}`;
    const invalid = value.match(/^Invalid account — (.+)$/);
    if (invalid) return `Account ungültig — ${invalid[1]}`;
    const queueLinks = value.match(/^(\d+) link\(s\) added to the queue$/);
    if (queueLinks) return `${queueLinks[1]} Link(s) zur Queue hinzugefügt`;
    const packagesAndLinks = value.match(/^(\d+) package\(s\), (\d+) link\(s\) (added|imported|exported)$/);
    if (packagesAndLinks) return `${packagesAndLinks[1]} Paket(e), ${packagesAndLinks[2]} Link(s) ${{ added: "hinzugefügt", imported: "importiert", exported: "exportiert" }[packagesAndLinks[3] as "added" | "imported" | "exported"]}`;
    const selected = value.match(/^(\d+) selected$/);
    if (selected) return `${selected[1]} ausgewählt`;
    const ago = value.match(/^(\d+) (min|hr|day) ago$/);
    if (ago) return `vor ${ago[1]} ${ago[2] === "min" ? "Min" : ago[2] === "hr" ? "Std" : "Tag"}`;
    const validation = value.match(/^(.+): (Add at least one account|Enter an access token|Enter a login or email address|Enter a password|The daily limit must be a number >= 0|Enter at least one valid API key)\.$/);
    if (validation) {
      const messages: Record<string, string> = {
        "Add at least one account": "Mindestens einen Account hinzufügen",
        "Enter an access token": "Bitte Zugangstoken eintragen",
        "Enter a login or email address": "Bitte Login oder E-Mail eintragen",
        "Enter a password": "Bitte Passwort eintragen",
        "The daily limit must be a number >= 0": "Tageslimit muss eine Zahl >= 0 sein",
        "Enter at least one valid API key": "Bitte mindestens einen gültigen API-Key eintragen"
      };
      return `${validation[1]}: ${messages[validation[2]]}.`;
    }
    const clipboard = value.match(/^Clipboard: (\d+) link\(s\) detected$/);
    if (clipboard) return `Zwischenablage: ${clipboard[1]} Link(s) erkannt`;
    const disabledKeys = value.match(/^(\d+\/\d+) API keys disabled\.$/);
    if (disabledKeys) return `${disabledKeys[1]} API-Keys deaktiviert.`;
    const accountCheck = value.match(/^Account check: (\d+\/\d+) logins valid, (\d+) with premium\.$/);
    if (accountCheck) return `Account-Check: ${accountCheck[1]} Login gültig, ${accountCheck[2]} mit Premium.`;
    const scopedAccountCheck = value.match(/^(Active|All) accounts: (\d+\/\d+) logins valid, (\d+) with premium\.$/);
    if (scopedAccountCheck) return `${scopedAccountCheck[1] === "Active" ? "Aktive" : "Alle"} Accounts: ${scopedAccountCheck[2]} Login gültig, ${scopedAccountCheck[3]} mit Premium.`;
    const removeAccount = value.match(/^Remove (.+) from the account list\?$/);
    if (removeAccount) return `Soll ${removeAccount[1]} wirklich aus der Accountliste entfernt werden?`;
    const resolved = value.match(/^Conflicts resolved: (\d+) overwritten, (\d+) skipped$/);
    if (resolved) return `Konflikte gelöst: ${resolved[1]} überschrieben, ${resolved[2]} übersprungen`;
    const importedDlc = value.match(/^DLC imported: (\d+) package\(s\), (\d+) link\(s\)$/);
    if (importedDlc) return `DLC importiert: ${importedDlc[1]} Paket(e), ${importedDlc[2]} Link(s)`;
    const imported = value.match(/^(Imported|Drag and drop): (\d+) package\(s\), (\d+) link\(s\)$/);
    if (imported) return `${imported[1] === "Imported" ? "Importiert" : "Drag-and-Drop"}: ${imported[2]} Paket(e), ${imported[3]} Link(s)`;
    const warnings = value.match(/^(\d+) errors, (\d+) warnings \(latest (\d+)\)$/);
    if (warnings) return `${warnings[1]} Fehler, ${warnings[2]} Warnungen (letzte ${warnings[3]})`;
    const capture = value.match(/^Capture links locally for (.+)\.$/);
    if (capture) return `Links für ${capture[1]} lokal erfassen.`;
    const copy = value.match(/^Click to copy (.+)$/);
    if (copy) return `${copy[1]} Klicken zum Kopieren`;
    const cancelledPart = value.match(/^· (\d+) cancelled$/);
    if (cancelledPart) return `· ${cancelledPart[1]} abgebrochen`;
    const quotaUnknown = value.match(/^(.+): unknown \((.+)\)$/);
    if (quotaUnknown) return `${quotaUnknown[1]}: unbekannt (${quotaUnknown[2]})`;
    const quota = value.match(/^(.+): (.+) free of (.+) \((.+)% free\) \| (.+)$/);
    if (quota) return `${quota[1]}: ${quota[2]} frei von ${quota[3]} (${quota[4]}% frei) | ${quota[5]}`;
    const namedLimit = value.match(/^(.+): (.+) limit must be a number >= 0\.$/);
    if (namedLimit) return `${namedLimit[1]}: ${namedLimit[2]} Limit muss eine Zahl >= 0 sein.`;
    const dailyBlocked = value.match(/^Daily limit reached, blocked until the daily reset(.*)$/);
    if (dailyBlocked) return `Tageslimit erreicht, bis zum Tagesreset gesperrt${dailyBlocked[1]}`;
    const failed = value.match(/^failed(.*)$/);
    if (failed) return `fehlgeschlagen${failed[1]}`;
    const timeout = value.match(/^Timeout\/cancellation(.*) → next account on retry$/);
    if (timeout) return `Timeout/Abbruch${timeout[1]} → nächster Account beim Retry`;
    const localLimit = value.match(/^Local daily limit reached \((.+) \/ (.+)\)\.$/);
    if (localLimit) return `Lokales Tageslimit erreicht (${localLimit[1]} / ${localLimit[2]}).`;
    const noUpdate = value.match(/^No update available \(v(.+)\)$/);
    if (noUpdate) return `Kein Update verfügbar (v${noUpdate[1]})`;
    const cookies = value.match(/^(\d+) BestDebrid cookies imported$/);
    if (cookies) return `${cookies[1]} BestDebrid-Cookies importiert`;
    const saved = value.match(/^(.+) saved$/);
    if (saved) return `${saved[1]} gespeichert`;
    const removeMega = value.match(/^Remove the Mega-Debrid account (.+)\?$/);
    if (removeMega) return `Soll der Mega-Debrid-Account ${removeMega[1]} wirklich entfernt werden?`;
    const removeKey = value.match(/^Remove the Debrid-Link key (.+)\?$/);
    if (removeKey) return `Soll der Debrid-Link-Key ${removeKey[1]} wirklich entfernt werden?`;
    const counterReset = value.match(/^(.+): Daily counter reset$/);
    if (counterReset) return `${counterReset[1]}: Tageszähler zurückgesetzt`;
    const actionFailed = value.match(/^(.+): (Reset|Toggle|Action) failed: (.+)$/);
    if (actionFailed) return `${actionFailed[1]}: ${{ Reset: "Reset", Toggle: "Umschalten", Action: "Aktion" }[actionFailed[2] as "Reset" | "Toggle" | "Action"]} fehlgeschlagen: ${actionFailed[3]}`;
    const toggleFailed = value.match(/^(.+) could not be toggled: (.+)$/);
    if (toggleFailed) return `${toggleFailed[1]} konnte nicht umgeschaltet werden: ${toggleFailed[2]}`;
    const historyQuestion = value.match(/^Remove (\d+) entries from history\?$/);
    if (historyQuestion) return `${historyQuestion[1]} Einträge aus dem Verlauf entfernen?`;
    const historyRemoved = value.match(/^(\d+) history entries removed$/);
    if (historyRemoved) return `${historyRemoved[1]} Verlaufseinträge entfernt`;
    const removeCollection = value.match(/^Do you really want to remove collection (.+) with (\d+) link\(s\)\?$/);
    if (removeCollection) return `Soll die Sammlung ${removeCollection[1]} mit ${removeCollection[2]} Link(s) wirklich entfernt werden?`;
    const removeEmptyCollection = value.match(/^Do you really want to remove the empty collection (.+)\?$/);
    if (removeEmptyCollection) return `Soll die leere Sammlung ${removeEmptyCollection[1]} wirklich entfernt werden?`;
    const pageStatus = value.match(/^Page ([\d.,\s]+) of ([\d.,\s]+)$/);
    if (pageStatus) return `Seite ${pageStatus[1]} von ${pageStatus[2]}`;
    const collectorSelection = value.match(/^Select (.+) from (.+), line (\d+)$/);
    if (collectorSelection) return `${collectorSelection[1]} aus ${collectorSelection[2]}, Zeile ${collectorSelection[3]} auswählen`;
    const moveColumnDirection = value.match(/^Move (.+) (left|right)$/);
    if (moveColumnDirection) return `${enToDe.get(moveColumnDirection[1]) ?? moveColumnDirection[1]} nach ${moveColumnDirection[2] === "left" ? "links" : "rechts"} verschieben`;
    const moveColumn = value.match(/^Move (.+)$/);
    if (moveColumn) return `${enToDe.get(moveColumn[1]) ?? moveColumn[1]} verschieben`;
    const packageCount = value.match(/^(\d+) package\(s\)$/);
    if (packageCount) return `${packageCount[1]} Paket(e)`;
    const linkCount = value.match(/^(\d+) link\(s\)$/);
    if (linkCount) return `${linkCount[1]} Link(s)`;
    const exportSelected = value.match(/^Export selected (packages|files) \(([\d.,]+)\)$/);
    if (exportSelected) return `Ausgewählte ${exportSelected[1] === "packages" ? "Pakete" : "Dateien"} exportieren (${englishNumberToGerman(exportSelected[2])})`;
    const toggleAll = value.match(/^Toggle all ([\d.,]+)$/);
    if (toggleAll) return `Alle ${englishNumberToGerman(toggleAll[1])} umschalten`;
    const removeSelected = value.match(/^Remove selected \(([\d.,]+)\)$/);
    if (removeSelected) return `Ausgewählte entfernen (${englishNumberToGerman(removeSelected[1])})`;
    const copied = value.match(/^(.+) copied$/);
    if (copied) return `${copied[1]} kopiert`;
    const suffixes: Array<[RegExp, string]> = [
      [/^Select (.+)$/, "$1 auswählen"], [/^Collapse (.+)$/, "$1 einklappen"], [/^Expand (.+)$/, "$1 ausklappen"],
      [/^Enable (.+)$/, "$1 aktivieren"], [/^Disable (.+)$/, "$1 deaktivieren"], [/^(.+) actions$/, "$1 Aktionen"], [/^Remove (.+)$/, "$1 entfernen"], [/^Copy (.+)$/, "$1 kopieren"]
    ];
    for (const [pattern, replacement] of suffixes) if (pattern.test(value)) return value.replace(pattern, replacement);
    return value
      .replace(/Extract automatically/g, "Automatisch entpacken")
      .replace(/Waiting to retry/g, "Wartet auf Wiederholung")
      .replace(/Failed after (\d+) attempts/g, "Fehlgeschlagen nach $1 Versuchen")
      .replace(/(\d+) errors/g, "$1 Fehler");
  }
}

export function translateUiText(value: string, language: AppLanguage): string {
  const len = value.length;
  if (len === 0) return value;
  const firstCode = value.charCodeAt(0);
  const lastCode = value.charCodeAt(len - 1);
  let leading = "";
  let trailing = "";
  let core = value;
  if (firstCode <= 32 || firstCode >= 160 || lastCode <= 32 || lastCode >= 160) {
    const trimmedStart = value.trimStart();
    if (!trimmedStart) return value;
    const startIdx = len - trimmedStart.length;
    core = trimmedStart.trimEnd();
    const endIdx = startIdx + core.length;
    if (startIdx > 0) leading = value.slice(0, startIdx);
    if (endIdx < len) trailing = value.slice(endIdx);
  }
  const staticMap = language === "en" ? deToEn : enToDe;
  let translated = staticMap.get(core);
  if (translated === undefined) {
    const cache = translationCacheByLang[language];
    translated = cache.get(core);
    if (translated === undefined) {
      translated = translateDynamic(core, language);
      if (cache.size >= TRANSLATION_CACHE_LIMIT) {
        cache.clear();
      }
      cache.set(core, translated);
    }
  }
  if (!leading && !trailing) return translated;
  return `${leading}${translated}${trailing}`;
}

type Localizer = { setLanguage: (language: AppLanguage) => void; disconnect: () => void };

const SKIPPED_LOCALIZER_TAGS = new Set(["SCRIPT", "STYLE", "CANVAS", "NOSCRIPT"]);
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function isSkippedLocalizerElement(element: Element): boolean {
  return element.namespaceURI === SVG_NAMESPACE || SKIPPED_LOCALIZER_TAGS.has(element.tagName);
}

export function createUiLocalizer(documentRef: Document, initialLanguage: AppLanguage): Localizer {
  let language = initialLanguage;
  const sourceText = new WeakMap<Text, string>();
  const renderedText = new WeakMap<Text, string>();
  const sourceAttributes = new WeakMap<Element, Map<string, string>>();
  const renderedAttributes = new WeakMap<Element, Map<string, string>>();

  const hasIgnoredAncestor = (node: Node): boolean => {
    const parent = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    return parent !== null && parent.closest('[data-i18n-ignore="true"]') !== null;
  };

  const localizeText = (node: Text, checkAncestor: boolean): void => {
    const current = node.data;
    const lastRendered = renderedText.get(node);
    if (lastRendered === current) return;
    if (checkAncestor && hasIgnoredAncestor(node)) return;
    if (!sourceText.has(node) || lastRendered !== undefined) {
      sourceText.set(node, current);
    }
    const next = translateUiText(sourceText.get(node) ?? current, language);
    renderedText.set(node, next);
    if (current !== next) node.data = next;
  };

  const localizeSingleAttribute = (element: Element, attribute: string, checkAncestor: boolean): void => {
    const current = element.getAttribute(attribute);
    if (current === null) return;
    let rendered = renderedAttributes.get(element);
    const lastRendered = rendered?.get(attribute);
    if (lastRendered === current) return;
    if (checkAncestor && hasIgnoredAncestor(element)) return;
    let sources = sourceAttributes.get(element);
    if (!sources) {
      sources = new Map();
      sourceAttributes.set(element, sources);
    }
    if (!rendered) {
      rendered = new Map();
      renderedAttributes.set(element, rendered);
    }
    if (!sources.has(attribute) || lastRendered !== undefined) {
      sources.set(attribute, current);
    }
    const next = translateUiText(sources.get(attribute) ?? current, language);
    rendered.set(attribute, next);
    if (current !== next) element.setAttribute(attribute, next);
  };

  const localizeElement = (element: Element, checkAncestor: boolean): void => {
    if (!element.hasAttributes() || isSkippedLocalizerElement(element)) return;
    if (checkAncestor && hasIgnoredAncestor(element)) return;
    for (let i = 0; i < attributes.length; i += 1) {
      localizeSingleAttribute(element, attributes[i], false);
    }
  };

  const localizeSubtree = (root: Node): void => {
    if (root.nodeType === Node.TEXT_NODE) {
      localizeText(root as Text, true);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const rootEl = root as Element;
    if (isSkippedLocalizerElement(rootEl) || rootEl.getAttribute("data-i18n-ignore") === "true" || hasIgnoredAncestor(rootEl)) {
      return;
    }
    const stack: Node[] = [rootEl];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType === Node.TEXT_NODE) {
        localizeText(node as Text, false);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (isSkippedLocalizerElement(el) || el.getAttribute("data-i18n-ignore") === "true") {
        continue;
      }
      if (el.hasAttributes()) {
        for (let i = 0; i < attributes.length; i += 1) {
          localizeSingleAttribute(el, attributes[i], false);
        }
      }
      for (let child = el.lastChild; child !== null; child = child.previousSibling) {
        if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.ELEMENT_NODE) {
          stack.push(child);
        }
      }
    }
  };

  const localizeTreeOnLanguageChange = (root: Node): void => {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const stack: Node[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        const current = textNode.data;
        const lastRendered = renderedText.get(textNode);
        if (!sourceText.has(textNode) || (lastRendered !== undefined && current !== lastRendered)) {
          sourceText.set(textNode, current);
        }
        const next = translateUiText(sourceText.get(textNode) ?? current, language);
        renderedText.set(textNode, next);
        if (current !== next) textNode.data = next;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (isSkippedLocalizerElement(el) || el.getAttribute("data-i18n-ignore") === "true") {
        continue;
      }
      if (el.hasAttributes()) {
        let sources = sourceAttributes.get(el);
        let rendered = renderedAttributes.get(el);
        for (let i = 0; i < attributes.length; i += 1) {
          const attribute = attributes[i];
          const current = el.getAttribute(attribute);
          if (current === null) continue;
          if (!sources) {
            sources = new Map();
            sourceAttributes.set(el, sources);
          }
          if (!rendered) {
            rendered = new Map();
            renderedAttributes.set(el, rendered);
          }
          const lastRendered = rendered.get(attribute);
          if (!sources.has(attribute) || (lastRendered !== undefined && current !== lastRendered)) {
            sources.set(attribute, current);
          }
          const next = translateUiText(sources.get(attribute) ?? current, language);
          rendered.set(attribute, next);
          if (current !== next) el.setAttribute(attribute, next);
        }
      }
      for (let child = el.lastChild; child !== null; child = child.previousSibling) {
        if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.ELEMENT_NODE) {
          stack.push(child);
        }
      }
    }
  };

  const observer = new MutationObserver((mutations) => {
    if (mutations.length === 1) {
      const mutation = mutations[0];
      if (mutation.type === "characterData") {
        localizeText(mutation.target as Text, true);
      } else if (mutation.type === "attributes") {
        const el = mutation.target as Element;
        if (!isSkippedLocalizerElement(el)) {
          if (mutation.attributeName) localizeSingleAttribute(el, mutation.attributeName, true);
          else localizeElement(el, true);
        }
      } else {
        for (let i = 0; i < mutation.addedNodes.length; i += 1) {
          localizeSubtree(mutation.addedNodes[i]);
        }
      }
      return;
    }
    const seenTexts = new Set<Text>();
    const seenAdded = new Set<Node>();
    for (let m = 0; m < mutations.length; m += 1) {
      const mutation = mutations[m];
      if (mutation.type === "characterData") {
        const t = mutation.target as Text;
        if (!seenTexts.has(t)) {
          seenTexts.add(t);
          localizeText(t, true);
        }
      } else if (mutation.type === "attributes") {
        const el = mutation.target as Element;
        if (!isSkippedLocalizerElement(el)) {
          if (mutation.attributeName) localizeSingleAttribute(el, mutation.attributeName, true);
          else localizeElement(el, true);
        }
      } else {
        for (let i = 0; i < mutation.addedNodes.length; i += 1) {
          const added = mutation.addedNodes[i];
          if (!seenAdded.has(added)) {
            seenAdded.add(added);
            localizeSubtree(added);
          }
        }
      }
    }
  });
  const start = (): void => {
    documentRef.documentElement.lang = language;
    localizeTreeOnLanguageChange(documentRef.body);
    observer.observe(documentRef.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...attributes] });
  };
  start();
  return {
    setLanguage(nextLanguage) {
      if (language === nextLanguage) return;
      language = nextLanguage;
      documentRef.documentElement.lang = language;
      localizeTreeOnLanguageChange(documentRef.body);
    },
    disconnect() { observer.disconnect(); }
  };
}
