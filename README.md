# SOL predikcia

Appka, ktorá nonstop sleduje cenu SOL a BTC, učí sa zo sviečok a patternov, ukazuje LONG / SHORT / ČAKAŤ
a posiela signály do mobilu cez [ntfy](https://ntfy.sh). Beží na vlastnom serveri (Debian alebo Ubuntu).

## Inštalácia na server (raz)

Prihlás sa na server ako `root` a vlož jeden riadok. Namiesto `NAZOV-KANALA` daj názov svojho kanála z appky ntfy:

```
apt-get update; apt-get install -y curl; curl -fsSL https://raw.githubusercontent.com/samuelkral-cmyk/sol-notifikacie/main/install.sh | bash -s -- NAZOV-KANALA
```

O pár minút okno napíše HOTOVO a do mobilu príde správa. Ťukni na ňu a otvorí sa appka.

## Ako to ďalej funguje

- Server si každé 2 minúty pozrie, či je tu nová úprava. Najprv ju vyskúša, až potom nasadí. Keď nenabehne, vráti predošlú verziu.
- Učenie, signály a zálohy sú len na serveri v priečinku `/var/lib/sol`. Úpravy sa ich nedotknú.
- Tajný odkaz a názov kanála sú len na serveri v súbore `/etc/sol.env`. Tu na GitHub ich nikdy nedávaj.

## Súbory

| súbor | čo robí |
|---|---|
| `server.js` | program, ktorý beží nonstop: cena, model, učenie, signály, stránka |
| `engine.js` | výpočet predpovedí a hľadanie patternov |
| `index.html`, `app.js` | stránka appky |
| `seed.json` | učenie prenesené z appky v Claude (použije sa len pri prvom štarte) |
| `install.sh` | inštalácia na server |
| `update.sh` | automatické úpravy a kontrola behu |

## Keď niečo nejde (na serveri)

```
systemctl status sol          # beží appka?
journalctl -u sol -n 50       # čo naposledy robila
systemctl restart sol         # spustiť znova
sol-odkaz                     # ukáže tajný odkaz na appku a QR kód
sol-kluc                      # voliteľné: vloží API kľúč, učenie patternu potom posudzuje Claude
```

Nie je to finančné poradenstvo. Predpoveď je odhad z minulých dát.
