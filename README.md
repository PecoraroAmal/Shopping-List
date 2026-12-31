# Shopping-List

Lista degli acquisti personale: cosa voglio comprare, per chi, quanto mi convince e com'è andata.

## Uso

- Alla prima apertura scrivi il nome del dispositivo e il token; l'ingranaggio riapre le impostazioni.
- Aggiungi una voce con nome, link, **Per me** / **Per altri**, voto da 1 a 5 stelle e nota.
- Dal link il sito prende foto e prezzo (non tutti i negozi li concedono). Il prezzo è quello del momento in cui salvi: per rileggerlo, apri la voce, svuota il campo e salva. Puoi sempre scriverlo a mano; se la foto non compare, incolla l'indirizzo di un'immagine in **Nota e immagine**.
- **Al carrello** mette la voce nella spesa: in basso vedi il totale, che segue il filtro scelto. Il carrello è interno al sito, non è quello del negozio.
- Spunta **Comprato** per spostare la voce in "Comprati", poi scrivi la recensione con il suo voto.
- La barra di ricerca cerca nel nome e nel link; accanto puoi ordinare per prezzo (le voci senza prezzo restano in fondo).
- Puoi filtrare, modificare (matita) ed eliminare (cestino). La lista si aggiorna ogni 15 secondi e tiene al massimo 500 voci.

## Configurazione

| Variabile | Obbligatoria | Predefinito | Descrizione |
|-----------|--------------|-------------|-------------|
| `SHOPPING_TOKEN` | sì | | Token di accesso, almeno 16 caratteri (`openssl rand -hex 24`) |
| `PORT` | no | `3220` | Porta locale |
| `HOST` | no | `127.0.0.1` | Indirizzo di ascolto: lascialo così |
| `DATA_FILE` | no | `data/items.json` | Percorso del file dati |

Il repository è pubblico: non scrivere token o dati in file committati.

## Crediti

Icone [Font Awesome Free](https://fontawesome.com) (CC BY 4.0).
