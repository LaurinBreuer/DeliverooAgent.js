# Changelog

Agent w `fromScratch/` jest pisany od zera z laboratoriów, nie z `challenge1/`. Stary `challenge1/agent.js` i lab4 są tylko przeciwnikami w benchmarku.

## Ruch i myślenie

Serwer trzyma jedną akcję naraz. Następny `emitMove` wychodzi w tej samej turze pętli, zaraz po ack. `onSensing` tylko dopisuje fakty. Dijkstra, sortowanie opcji i log nie siedzą w handlerze sensingu.

`movement_duration` jest czytany z `onConfig`. W kodzie nie ma snu 50 ms. Decay na krok to `movement_duration / decayMs` z konfiguracji, nigdy z zmierzonego lagu.

Na lokalnym Windowsie ack bywa wyraźnie wyższy niż limit (około 112 ms przy limicie 50 ms i około 55 ms przy 20 ms). Serwer czeka na swój zegar `CLOCK`, a system zaokrągla krótkie timery. `cycle` równy `ack` znaczy, że klient nie dokłada myślenia. W teście kółka przerwa między ack a następnym ruchem była 0 ms.

## Decyzje, które zostały

Liczby są w `desires.js`, `intentions.js` i `planner.js`.

Paczka warta jest tyle, ile miała przy ostatnim widzeniu, minus czas podzielony przez decay serwera. Poza wzrokiem ta wartość jeszcze gaśnie: półokres **8 s**, po **15 s** wypada z opcji. Przy pełnym plecaku wymieniamy tylko paczkę widzianą w ciągu **1,5 s**.

Rywal jest bliżej, gdy jego prawdziwa droga (strzałki i skrzynie, bez traktowania agentów jako ścian) jest krótsza od naszej o więcej niż jeden krok. Wtedy paczka odpada. Remis zostawia **40%** nagrody. Manhattan odpadł, bo za ścianą wychodził krótszy niż droga i skreślaliśmy paczki, które dało się wziąć.

Dostawa jest warta sumę plecaka minus decay tej drogi. Nowa paczka wchodzi tylko wtedy, gdy jej nadwyżka nad dostawą jest większa niż **4** punkty (przy pustym plecaku wystarczy dodatni kurs). Do decayu serwera dochodzi koszt zwłoki: suma plecaka / **100** na krok objazdu, razy `movement_duration / 50`. Przy limicie 20 ms ta kara jest mniejsza niż przy 50 ms, bo krok trwa krócej. Wcześniejszy dzielnik 40 był taki sam na obu zegarach i na szybkiej mapie zjadał objazdy, które stary bot brał.

Paczka w promieniu **3** pól dodaje **30%** swojej wartości, dopóki jest miejsce w plecaku.

Pełny plecak jedzie na dostawę. Wymiana najsłabszej paczki tylko wtedy, gdy widoczna nowa bije ją o więcej niż **8** punktów po decayu objazdu. Odłożenie dolicza **1** krok, a gdy już stoimy na lepszej paczce, **2** kroki. Na kafelku `2` oddawany jest cały plecak, bez liczenia. Pickup po drodze, na polu, na którym właśnie stanęliśmy, nie ma progu.

W marszu nowy cel musi być lepszy o **12** punktów. Gdy do końca planu zostały najwyżej dwie akcje, próg spada do **6**. Przeliczenie jest co **4 × movement_duration**, albo od razu, gdy cel zniknął albo ruch został odrzucony. Trzy odrzucenia tego samego celu dają **5 s** cooldownu. Po odrzuceniu jest jeden oddech równy aktualnemu `movement_duration`, nie pętla w ścianę.

Eksploracja ma utility **0,05** i przegrywa z każdym dodatnim kursem. Między spawnerami wygrywa najdłużej niewidziany: wiek plus ciepło × **15000**, minus kroki × **100**. Ciepło połowi się co **60 s**.

Inny agent nie jest ścianą. Wejście na jego pole kosztuje **5** zamiast **1**, więc krótki objazd go omija, a jedyne przejście zostaje możliwe. Pamiętamy go **2 s**, a **1 s**, gdy w jednym sensingu widać co najmniej trzech. W szyjce albo na polu o stopniu ≤ **2** mniejszy `id` cofa się do **4** kroków, jeśli większy `id` stoi na następnym polu i był widziany w ciągu **1,5 s**. Ten unik ma utility tak wysoką, że przebija paczki.

Strzałka zabrania wejścia pod prąd. Wyjście jest wolne. Pchnięcie skrzyni kosztuje **4**, pchnięcie w szyjkę **16**. Skrzyni nie zostawiamy na kafelku, z którego nie ma zjazdu. Osobne szukanie korytarza (utility **0,2**, najwyżej 80 układów) włącza się tylko wtedy, gdy dostawa jest w ogóle nieosiągalna.

## Czego nie ruszaliśmy po pomiarach

Progi **4**, **8**, **6** i **12** zostały. Premia skupiska **0,3 / 3** jest taka sama jak u starego bota. Na mapie 20 ms największą różnicę zrobiło zdjęcie sztywnej kary `/40` i liczenie rywala drogą, nie Manhattanem.

## Benchmark

Jedna seria, 2 minuty, mapy `open`, `fast20`, `cap3`, `oneway`, `narrow`. Po ostatnim strojeniu, jedna powtórka, spawny losowe:

| Mapa | my vs lab4 | my vs stary bot | tłum (my / greedy / value / patrol) |
|---|---|---|---|
| otwarta | 134–148 | 248–305 | 188 / 132 / 89 / 0 |
| limit 20 ms | 514–464 | 508–497 | 307 / 241 / 328 / 0 |
| capacity 3 | 169–201 | 190–265 | 141 / 102 / 121 / 0 |
| strzałki | 600–0 | 518–375 | 416 / 109 / 112 / 0 |
| wąskie | 638–678 | 525–768 | 479 / 273 / 430 / 0 |

Surowe wiersze są w `bench/results.csv`. Jedna seria nie jest średnią.

## LLM

`llm.js` nie jest wołany z pętli ruchu. Klucz `LITELLM_API_KEY` zostaje w `.env`, którego git nie śledzi. Adres `https://llm.bears.disi.unitn.it`, model `qwen3.8`, tylko z VPN UniTN. Później osobny timer ma dostać skrót przekonań i oddać jeden cel, nie kierunek na następne pole.
