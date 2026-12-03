# Agent od zera

BDI z wykładów, z rozdzielonym ruchem i myśleniem. Notatki: [LECTURES.md](LECTURES.md).

```bash
node fromScratch/agent.js
```

`HOST` i `TOKEN` biorą się z `.env`. Samo `NAME` bez tokenu (tak robi benchmark) tworzy nowego agenta. Na serwerze uczelni zostaw token drużyny. Lokalnie:

```bash
$env:HOST="http://localhost:8080"; $env:TOKEN=""; node fromScratch/agent.js
```

## Co znaczy log

`intend` pada tylko przy zmianie celu. `SPEED` co 2 sekundy:

- `ack` — mediana czasu samego `emitMove`, aż serwer potwierdzi krok. Na Linuksie uczelni siada przy `limit`. Lokalnie na Windowsie bywa wyraźnie wyżej: serwer czeka jeszcze na swój zegar (`CLOCK`, domyślnie 50 ms), a system zaokrągla krótkie timery. To nie jest myślenie agenta.
- `gap` w teście kółka — milisekundy między ack a następnym `emitMove`. Ma być około 0–3. Tyle dokładamy my.
- `cycle` — od jednego wywołania ruchu do następnego (`ack` plus przerwa). Na czystym marszu jest prawie równe `ack`.
- `limit` — 50 albo 20, cokolwiek ustawi mapa. W kodzie nie ma stałego snu 50 ms.

## Kiedy wymienia paczkę

Przy pełnym plecaku bierzemy tylko widoczną paczkę, i tylko gdy po decayu objazdu bije najsłabszą o więcej niż około 8 punktów. Inaczej idziemy oddać. Najsłabsza jest odkładana na polu przed celem (`emitPutdown([id])`), potem krok i pickup. Paczka poza wzrokiem gaśnie przez 8 s i po 15 s wypada z opcji. Rywal, którego prawdziwa droga jest krótsza o więcej niż krok, skreśla cel. Na polu dostawy oddawany jest cały plecak.

## Co włącza się samo od mapy

Z `onConfig` i z kafelków, nie z nazwy mapy: czas kroku, decay, capacity, strzałki (zakaz wejścia pod prąd), skrzynie na `5`/`5!`, szyjki (ustępuje mniejszy `id`), ciepło spawnerów.

## Benchmark

Lokalny serwer Deliveroo.js na porcie 8080, hasło admina `admin`.

```bash
node fromScratch/bench/bench.mjs [sekundy] [powtórki] [mapy]
```

Domyślnie 40 s, 1 powtórka i wszystkie mapy. Czwarty argument to lista nazw po przecinku, na przykład `open,fast20,cap3,oneway,narrow`. Trzy ustawienia: kontra agenta z lab4, kontra `challenge1/agent.js`, oraz tłum (1 nasz + po 3 greedy / value / patrol). Mapy: otwarta, jednokierunkowa, wąskie, skrzynie, ta sama otwarta z limitem 20 ms, z capacity 3 i z szybkim decayem. NPC z pliku gry są wyłączane, żeby na mapie byli tylko odpaleni agenci. Wyniki: `fromScratch/bench/results.csv`. Decyzje i stałe: [CHANGELOG.md](CHANGELOG.md).

## LLM na challenge 2

`fromScratch/llm.js` jest tylko zarysem. Pętla ruchu go nie woła. Klucz zostaje w `.env` jako `LITELLM_API_KEY`, adres `https://llm.bears.disi.unitn.it`, model `qwen3.8`. Serwer widać z VPN UniTN. Później osobny timer (rzędu sekund) wyśle skrót przekonań i dostanie jeden cel: zbierz, oddaj, wymień, eksploruj. Kierunków na pole nadal nie wymyśla model.
