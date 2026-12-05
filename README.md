# Dividi audio

Sito statico per spezzare una registrazione lunga in tanti file MP3, oppure per unire tanti file in uno o più MP3. Tutto avviene nel browser: i file non vengono inviati a nessun server.

Due schede, **Dividi** e **Unisci**. Nessun account e nessun caricamento, anche se l'audio dura molte ore.

## Dividere

- Scegli un file audio sul tuo computer, oppure trascinalo nella zona tratteggiata (MP3, WAV, M4A, AAC, OGG, FLAC, WEBM e gli altri formati letti da ffmpeg).
- Scegli la durata di ogni parte, da 1 a 60 minuti. Il valore predefinito è 30. Puoi indicare anche i decimali, per esempio 12,5.
- L'app produce gli MP3 in ordine, con nomi chiari: `registrazione_001.mp3`, `registrazione_002.mp3`, e così via. L'ultima parte può essere più corta.
- Scarichi tutti i pezzi in un unico ZIP, oppure un file alla volta.

## Unire

- Scegli tanti file insieme, oppure trascinali nella zona tratteggiata: anche una cartella, se il browser la sa leggere. I file si aggiungono a quelli già in lista e tornano in ordine di nome. Puoi spostarli con Su e Giù, trascinarli, toglierli uno a uno, svuotare la lista, oppure rimetterli in ordine di nome. Un file che non è audio viene ignorato, con un avviso. L'unione segue la lista.
- Scegli quanto deve durare ogni file in uscita, da 1 a 60 minuti, oppure quanti file vuoi, da 1 a 999. L'altro valore si calcola subito e resta visibile.
- Esempio: 24 registrazioni da 5 minuti, con parti da 30 minuti, diventano 4 file da 30 minuti. Chiedendo 2 file, diventano 2 file da un'ora.
- Un file di partenza può essere tagliato tra due risultati, così ogni uscita rispetta la durata richiesta. L'ultimo file può essere più corto. Se indichi il numero di file, ciascuno può durare anche più di un'ora.
- I nomi sono `unione_001.mp3`, `unione_002.mp3`, e così via. Scarichi lo ZIP oppure un file alla volta.

Una registrazione di molte ore, anche di qualche GB, resta sul computer. ffmpeg.wasm la legge a blocchi (WORKERFS), senza copiarla tutta in memoria, e scrive un MP3 alla volta. Nella divisione, i file già MP3 vengono tagliati senza ricodifica. Gli altri formati diventano MP3 a 128 kbps, 44,1 kHz. Nell'unione, gli MP3 interi e compatibili vengono accostati senza ricodifica; se un file va tagliato, o se i formati non coincidono, l'audio diventa MP3 a 128 kbps, 44,1 kHz, stereo.

## Esecuzione in locale

Serve Node.js 18 o successivo.

```bash
npm ci
npm test
npm run build
npm start
```

Apri [http://127.0.0.1:4173](http://127.0.0.1:4173).

`npm test` controlla la divisione: quante parti escono da una durata e da una lunghezza, inizio e fine di ciascuna, l'ultima parte corta, e i valori non validi (durata 0, lunghezza 0, lunghezza oltre 60 minuti). Controlla l'unione: 24 file da 5 minuti diventano 4 file da 30 minuti oppure 2 file da un'ora, un file di partenza può finire a cavallo di due risultati, l'ordine conta, e i valori non validi vengono rifiutati. Controlla anche che lo ZIP si riapra e contenga i file giusti.

La prima operazione scarica nel browser il motore ffmpeg già copiato nel sito (circa 31 MB). Le registrazioni lunghe richiedono tempo, perché la codifica gira sul tuo computer, un pezzo alla volta. Puoi annullare con il pulsante Annulla.

## Deploy su Render

`render.yaml` descrive un sito statico:

- tipo `web` con `runtime: static`
- build: `npm ci && npm run build`
- cartella pubblicata: `dist`
- anteprime delle pull request: `previews.generation: automatic`

Su Render crea un Blueprint a partire dal repository, oppure un Static Site con lo stesso comando di build e la stessa cartella. Non serve un database né un servizio web: non c'è backend. Il sito pubblicato è HTML, CSS, JavaScript e il motore ffmpeg copiato in fase di build.

Il blueprint non disattiva l'auto-deploy. Render, salvo una scelta diversa nel pannello, pubblica di nuovo il sito a ogni push sul branch collegato al servizio (di solito `main`). Le pull request ottengono un'anteprima.

I siti statici di Render sono serviti da CDN con HTTPS. L'audio non viene caricato su Render: il browser legge i file locali e produce gli MP3.

## Limiti

- La codifica di molte ore può richiedere molto tempo. Il lavoro è volutamente un pezzo alla volta, per non esaurire la memoria del tab. Anche l'unione scrive un MP3 alla volta e, se un risultato è fatto di tanti pezzi, li codifica a gruppi.
- Gli MP3 già pronti restano nel browser fino al download o al ricaricamento della pagina. Un unico file di molte ore occupa più memoria di tanti file più corti.
- Il taglio segue i pacchetti audio: può spostarsi di qualche millisecondo rispetto al secondo esatto.
- Serve un browser aggiornato (Chrome, Edge, Firefox o Safari).
