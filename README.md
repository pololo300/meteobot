# MeteoBot

Bot de Telegram que envia captures dels models **AROME 1.3 km** i
**ECMWF/CEP 9 km** de Meteociel (`meteociel.fr/modeles/aromezoom.php` i
`meteociel.fr/modeles/ecmwf_ctrl.php`), vídeos amb línia de temps, el
radar de pluja del Meteocat i gràfics de neu i d'aigua embalsada.

El menú principal et deixa triar el model. En prémer un model surten les
variables disponibles: pluja, temperatura, vent, núvols, neu i, a AROME, CAPE.
Quan prems un botó, el bot envia la imatge del mapa amb el títol, el run i la
llegenda. A AROME la genera centrada a Catalunya amb les ciutats; a ECMWF/CEP
descarrega el mapa fix d'Europa. Després pots canviar l'hora des dels botons
que acompanyen la imatge.

## Requisits

- Node.js 20 o superior.
- `ffmpeg` (amb `libx264`) per generar els vídeos.
- Un token de bot de Telegram. Es crea parlant amb
  [@BotFather](https://t.me/BotFather): `/newbot` → nom → usuari → token.

## Posada en marxa

```bash
cd meteobot
npm install
cp .env.example .env
# Edita .env i posa-hi BOT_TOKEN
npm start
```

Per deixar-lo corrent en segon pla amb pm2:

```bash
cd meteobot
pm2 start src/bot.js --name meteobot
pm2 save
```

Perquè el bot torni a arrencar després de reiniciar el servidor, executa
`pm2 startup` una sola vegada, segueix les instruccions que mostra i torna a fer
`pm2 save`.

## Comandes

| Comanda | Què envia |
| --- | --- |
| `/start` | Menú principal amb els models |
| `/pluja [hora]` | Pluja acumulada d'AROME (mode 125) |
| `/temp [hora]` | Temperatura a 2 m d'AROME |
| `/vent [hora]` | Ratxes de vent d'AROME |
| `/nuvols [hora]` | Núvols d'AROME |
| `/neu [hora]` | Neu acumulada d'AROME |
| `/cape [hora]` | MUCAPE d'AROME |
| `/radar` | Vídeo del radar de pluja del Meteocat |
| `/embassaments` | Gràfics d'aigua embalsada de les Conques Internes |
| `/gruix` | Gràfics de gruix de neu de l'ICGC |
| `/mapa <mode> [hora]` | Qualsevol mode d'AROME de Meteociel (0-199) |
| `/hora [arome\|ecmwf] <hora>` | Canvia l'hora per defecte del model |
| `/id` | Mostra el teu ID d'usuari i de xat |
| `/ajuda` | Ajuda |

Les comandes de variables (`/pluja`, `/temp`, etc.) són dreceres d'AROME. Per
veure ECMWF/CEP, fes servir els botons del menú principal. Les hores d'AROME
van de `+1h` a `+51h`. Les d'ECMWF/CEP van de `+3h` a `+360h`: cada 3h fins a
`+144h` i cada 6h després. Les ratxes de vent d'ECMWF/CEP només estan
disponibles cada 6h. Els runs de 06Z i 18Z d'ECMWF només arriben a `+144h`.

Exemples:

```text
/pluja 6
/temp 24
/hora ecmwf 96
/mapa 125 12
```

`/embassaments` envia dos gràfics d'[embalses.net](https://www.embalses.net/cuenca-11-cataluna-interna.html):
el de l'any en curs (amb els dos anys anteriors i la mitjana dels últims 10)
i l'històric amb el volum mitjà mensual.

`/gruix` obre el menú d'estacions d'[InfoGruixNEU](https://www.icgc.cat/ca/Ambits-tematics/Riscos-i-emergencies/Allaus/Informacio-nivologica/InfoGruixNEU),
el servei de gruix de neu de l'ICGC. Hi ha les estacions de Sasseuva, Boí,
Bonaigua, Certascan, Cadí Nord, Malniu, Núria i Pastuïra. En triar-ne una, el
bot envia el gràfic d'evolució de la temporada actual amb el gruix mesurat i els
percentils 10, 30, 50, 70 i 90 %. Les dades s'actualitzen de dilluns a dissabte
a les 11:00.

## Vídeos

A sota de cada mapa hi ha el botó **🎬 Vídeo**, que envia un MP4 amb la barra de
progrés de Telegram com a línia de temps. A AROME va de +1h a +48h; a ECMWF/CEP,
de +3h a +360h (cada 3h fins a +144h i cada 6h després; les ratxes de vent, cada
6h). Es reprodueix a 2 fotogrames per segon (`VIDEO_FPS` a `src/bot.js`).

El bot baixa els fotogrames de Meteociel en paral·lel i munta el vídeo amb
`ffmpeg`. La primera vegada triga uns segons; després es reutilitza la cau.

## Radar

`/radar` (o **📡 Radar** al menú) envia un vídeo amb l'última hora observada pel
[radar del Meteocat](https://www.meteo.cat/observacions/radar) i la predicció a
una hora vista, amb un fotograma cada 6 minuts. La capçalera és blava a les
observacions i taronja a la predicció.

## Restringir l'accés

Per defecte el bot és obert a qualsevol persona que el trobi. Per limitar-lo:

1. Envia `/id` al bot i apunta el número d'usuari.
2. Posa'l a `.env`:

```env
ALLOWED_USER_IDS=123456789
```

3. Reinicia el bot (`pm2 restart meteobot`).

Pots posar diversos IDs separats per comes. Només s'accepten IDs numèrics.

## Configuració

Totes les opcions són al `.env`:

- `DEFAULT_HOUR`: hora inicial en prémer una variable (per defecte `1`). Cada
  model l'ajusta al seu rang: AROME d'1 a 51, ECMWF/CEP de 3 a 360 amb els
  passos vàlids.
- `CITY_MODE`: etiquetes de ciutats d'AROME: `-1` cap, `20000` poques, `5000`
  mitjanes, `0` totes.
- `CITY_SIZE`: mida de les etiquetes d'AROME (4-20).
- `LAYER`: `000` sense carreteres, `111` amb carreteres, rius i relleu (AROME).
- `ZOOM`, `OFFSET_X`, `OFFSET_Y`: vista del mapa d'AROME. La configuració actual
  és `ZOOM=2` i `4500,9300`, centrada a Catalunya amb detall. Per una vista més
  àmplia de Catalunya: `ZOOM=1` i `3200,9000`. Per veure tota França: `ZOOM=0` i
  `384,384`. El visor de Meteociel fa servir aquestes coordenades. ECMWF/CEP no
  admet zoom: sempre envia el mapa d'Europa sencer.
- `CACHE_MINUTES`: minuts que es reutilitza una imatge (per defecte `10`).
- `CACHE_RETAIN_DAYS`: dies que es guarden les imatges i vídeos vells a
  `cache/`.
- `FFMPEG_PATH`: opcional, si `ffmpeg` no és al `PATH`.

## Notes

- Les imatges d'AROME es generen amb el mateix servei de Meteociel que fa les
  animacions del visor. Les d'ECMWF/CEP són mapes fixes d'Europa que es
  descarreguen del run corresponent. El bot les guarda en cau per no repetir
  peticions innecessàries.
- Els vídeos també es guarden a `cache/`; `CACHE_RETAIN_DAYS` els esborra
  quan són vells.
- Les dades són de Meteociel / Météo-France i ECMWF, Meteocat, embalses.net i ICGC.
  Aquest bot no és oficial.
- Si Meteociel canvia el visor o el generador d'imatges, pot caldre ajustar
  `src/meteociel.js`. Els models i les variables són a `src/models.js`. Els
  gràfics de neu són a `src/icgc.js`, el radar a `src/radar.js` i els d'embassaments a `src/embalses.js`.
