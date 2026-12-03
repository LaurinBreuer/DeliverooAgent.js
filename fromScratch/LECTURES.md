# Autonomous Software Agents — mięso wykładów

Skrót do czytania. Zostały definicje, pętle sterowania, wzory i semantyka Deliveroo.js. Wycięte są slajdy „Questions?”, logistyka zajęć i biogramy. Źródła: slajdy labów (markdown Marp w tym repo) oraz PDF-y teorii z katalogu przedmiotu.

To jest notatnik, z którego wynika architektura agenta w `fromScratch/`. Gra liczy punkty szybciej, niż da się „pomyśleć od zera” na każdym polu.

---

## 1. Gra Deliveroo.js

Siatka. Każdy ruch trwa `player.movement_duration` milisekund (domyślnie **50**, na części map challenge **20**). Serwer trzyma mutex: jedna akcja agenta naraz, ack wraca po zakończeniu ruchu. Szybciej niż ten limit się nie da. Pickup i putdown są natychmiastowe, ale też zajmują mutex.

Kierunki: `right` x+1, `left` x-1, `up` y+1, `down` y-1. W trakcie animacji współrzędna jest ułamkowa (najpierw około 0.6 w stronę celu, potem domknięcie). Oba kafelki, startowy i docelowy, są wtedy zajęte. Wejście na kafelek z innym agentem odrzuca ruch i daje ostrzeżenie. 1000 ostrzeżeń rozłącza.

Kafelki:

| Kod | Znaczenie |
|---|---|
| `0` | ściana |
| `1` | spawner paczek |
| `2` | dostawa (punkty) |
| `3` | zwykłe pole |
| `4` | baza, chodzalna, rysowana inaczej |
| `5` / `5!` | pole, po którym sunie skrzynia; `5!` startuje ze skrzynią |
| `6` `7` `8` | bateria, drzwi, klucz — tylko z pluginem, inaczej zwykłe pole |
| `9` | podwójna dostawa tylko z pluginem `double-delivery` |
| `← ↑ → ↓` | nie wolno **wejść** pod prąd strzałki |

Strzałka `→` zabrania wejścia z prawego sąsiada (ruch `left` na ten kafelek). Analogicznie pozostałe. Wyjście z kafelka jest dozwolone w każdą stronę. Prostopadłe wejście jest dozwolone. W kodzie serwera (`Tile.allowsMovementFrom`) zakazany jest dokładnie wektor przeciwny do strzałki.

Sensing: Manhattan, `x_offset + y_offset < observation_distance` (często 5; `-1` = cały świat). Poza tym obszarem nic nie jest faktem, tylko wspomnieniem. `sensing.positions` to kafelki, które naprawdę widzę. `self` to ja. Paczka: `{id, x, y, carriedBy, reward}`.

Paczki pojawiają się na `1` co `generation_event`, do `parcels.max`, z nagrodą około `reward_avg ± reward_variance`. Co `decaying_event` nagroda spada o 1, także w plecaku. Przy 0 paczka znika. `frame` znaczy „co tick zegara” (`CLOCK`, często 50 ms) — to jest szybkie wygasanie. `infinite` znaczy brak spadku.

`capacity: -1` to brak limitu. Inaczej pickup bierze wolne paczki z mojego kafelka, aż skończą się miejsca, w kolejności, w jakiej leżą na polu. Dlatego nie wolno odkładać słabej paczki na to samo pole, z którego chcę podnieść lepszą: przy jednym wolnym miejscu serwer może podnieść z powrotem tę odłożoną.

`putdown` bez listy id (pusta lista w SDK) oddaje **wszystkie** niesione. Lista id oddaje tylko te. Na kafelku `2` nagroda wchodzi do wyniku i paczka znika. Gdzie indziej zostaje na ziemi. Nagroda nigdy nie rośnie, więc stanie na dostawie z czymkolwiek w plecaku oznacza: oddaj teraz.

Skrzynia jedzie tylko po polach `5`/`5!`. Wejście w nią pcha ją o jedno pole, jeśli pole za nią jest wolnym polem `5` i nie jest zablokowane. Inaczej ruch pada.

Token to ten sam agent. Samo `NAME` bez tokenu tworzy nowego. Ten sam token w przeglądarce i w skrypcie to jedna postać.

Komunikacja: `emitSay(toId, msg)`, `emitAsk` (czeka na odpowiedź), `emitShout`. Misje ogłasza `mission-master`. Treść skryptu misji **nie** przychodzi do agenta, tylko zdanie na czacie.

Pluginy, które mogą wrócić później: `energy`, `keys-doors`, `double-delivery`, `shooter`, `ghost`, `push`, `rotation`, `missions`. Pierwszy challenge ich nie wymaga. Nie siedzą w pętli ruchu.

## 2. API i pętla zdarzeń Node

`DjsConnect(host, token, name)` zwraca socket. `emitMove` / `emitPickup` / `emitPutdown` to Promise aż do ack. `await` układa akcje w szereg. `onSensing` **nie** jest awaited: nowy sensing wchodzi, gdy jeszcze trwa ruch. Dwa równoległe `emitMove` kłócą się o mutex.

Kolejność w Node, która ma znaczenie przy 20 ms:

1. `process.nextTick`
2. mikrotaski Promise (kontynuacja `await`)
3. makrotaski: `setImmediate`, `setTimeout`, I/O, czyli też sensing

Kontynuacja po ack jest mikrotaskiem, więc następny `emitMove` da się wysłać **zanim** ciężki handler sensingu dostanie proces. Warunek: handler sensingu, który już trwa, nie może liczyć ścieżki. Wtedy ack czeka, a na mapie 20 ms widać stanie na polu.

Współrzędna `0` jest legalna. Porównanie z `undefined`, nie z prawdą/fałszem.

`import 'dotenv/config'` ładuje `.env` i **nie nadpisuje** zmiennych już ustawionych w środowisku. Benchmark korzysta z tego: pusty `TOKEN` i własne `NAME` zostają, nawet gdy w `.env` jest token drużyny.

## 3. Architektury

Architektura wewnętrzna: jak jeden agent składa percepcję, decyzję i akcję. Architektura społeczna: role i koordynacja wielu agentów. Na challenge 1 gra jeden agent drużyny, więc liczy się wnętrze.

Kolejne szkoły nie kasują poprzednich:

- symboliczna: jawny model, dedukcja, wolna
- reaktywna (Brooks): bodziec → akcja, szybko, krótkowzrocznie, warstwy (omijaj, wędruj, eksploruj)
- hybrydowa / warstwowa: szybka reakcja plus wolniejsza deliberacja
- BDI: przekonania, pragnienia, intencje, praktyczne rozumowanie
- LLM: język jako planista, sekundy opóźnienia

Nasz agent jest hybrydą. Wykonawca jest reaktywny wobec **gotowej** ścieżki. Umysł jest BDI i odzywa się co kilka kroków, nie co sensing.

Zasoby są ograniczone. Agent, który deliberuje bez końca, nie ma czasu działać. Wybiera stan rzeczy, który nie musi być optymalny, i się go trzyma, dopóki nie ma powodu puścić.

## 4. Przekonania i rewizja

`brf: Beliefs × Percept → Beliefs`. Nowa obserwacja nie jest całym światem.

Trzy modele z labu:

- **bez pamięci** — wierz tylko w to, co widać teraz. Proste i ślepe na wszystko za rogiem.
- **z pamięcią** — dopisuj historię i czas. Pozycja sprzed chwili zostaje, nawet gdy obiekt wyszedł z pola widzenia.
- **z niepewnością** — brak percepcji jest informacją tylko **wewnątrz** `sensing.positions`. Widzę kafelek, a agenta tam nie ma → wiara skasowana. Nie widzę kafelka → wiara zostaje, ze stemplem czasu.

Revision a update. Revision: świat się nie zmienił, moje dane były złe. Update: świat się zmienił (ktoś wziął paczkę, skrzynia sunęła). W Deliveroo prawie wszystko jest update’em.

Niespójność (skok o dwa pola, kłamstwo innego agenta) rozstrzyga się minimalną zmianą albo priorytetem świeższej obserwacji. Nie trzymamy obu pozycji naraz.

Częściowy widok paczki, której nie widać: może nadal leży. Szacunek z wykładu:

- im dłużej i im bliżej rywal, tym mniejsza szansa, że paczka czeka
- `EV = P(jeszcze tam) × reward`
- bliższy rywal obniża P, nie zeruje jej automatycznie, chyba że jest wyraźnie pierwszy

W agencie robimy prostszą, jawną wersję tego samego: nagroda maleje z zegarem (`reward - (teraz - widziano) / decayMs`), a paczka, do której rywal ma nie więcej kroków niż ja, wchodzi do utility z ułamkiem nagrody. Poza zasięgiem wzroku jej nie wyrzucamy, dopóki nagroda szacowana nie spadnie do zera albo nie zobaczę pustego kafelka.

Przekonania o cudzych intencjach („on idzie po tę paczkę”) są drogie: trzeba zgadywać cudzy plan. Na challenge wystarcza odległość.

## 5. Agent reaktywny i dlaczego nie wystarcza

Pętla reaktywna: każdy sensing albo każdy krok liczy akcję od nowa. Najbliższa paczka, krok, powtórz.

Skutki z labu:

- dwie paczki w tej samej odległości → oscylacja
- nagroda ignorowana, liczy się tylko dystans
- brak mapy (`blind_move`) → wieczne próby wejścia w ścianę
- czekanie na następny sensing z całkowitymi współrzędnymi między krokami → tempo dużo gorsze niż `movement_duration`

Reaktywność jest dobra jako wykonawca jednego kroku. Cel musi być intencją, inaczej agent zmienia zdanie na każdym polu.

## 6. BDI i praktyczne rozumowanie

Rozumowanie teoretyczne zmienia przekonania. Praktyczne (Bratman) waży, **co zrobić**. Dwa etapy:

1. **deliberacja** — jaki stan rzeczy chcę osiągnąć. Wynik: intencja.
2. **means-ends** — jak. Wynik: plan. W AI to planowanie.

Intencja jest mocniejsza niż pragnienie. Pragnienie jeszcze konkuruje. Intencja jest zobowiązaniem: filtruje sprzeczne cele, pcha do działania, przeżywa jedną porażkę (spróbuj innego planu), nie obejmuje skutków ubocznych (idę do dentysty, nie „zamierzam” bólu).

Funkcje:

- `options: Beliefs × Intentions → Desires`
- `filter: Beliefs × Desires × Intentions → Intentions`
- planowanie: cel + przekonania + akcje → ciąg akcji

Pętla z wykładu:

```text
while true:
  obserwuj
  zrewiduj przekonania
  deliberuj następną intencję
  zbuduj albo wybierz plan
  wykonaj plan
```

W dynamicznej grze „wykonaj cały plan, potem pomyśl” jest za sztywne. „Pomyśl po każdej akcji” zjada czas ruchu. Stąd meta-kontrola: **czy** w ogóle przeliczać.

Zobowiązania:

- **ślepe (fanatyczne)** — trzymaj intencję, aż uwierzysz, że osiągnięta. Blokada na drodze nie istnieje dla tego agenta. Nie działa.
- **single-minded** — puść, gdy osiągnięta albo już niemożliwa. Nadal nie korzysta z lepszej paczki, która pojawiła się po drodze.
- **reconsideration** — po akcji sprawdź, czy inna intencja nie jest wyraźnie lepsza. Kosztowne, jeśli robi się to zawsze.

Kinny i Georgeff: **bold** (rzadko przelicza) wygrywa, gdy świat się wolno zmienia. **cautious** (po każdej akcji) wygrywa, gdy świat się zmienia często. Challenge jest cautious-owy w sensie treści (15 agentów, wygasające paczki) i bold-owy w sensie zegara (20–50 ms). Kompromis: przeliczaj co kilka kroków i natychmiast, gdy cel zniknął albo ruch odrzucono. Nie przerywaj wykonawcy, podmieniaj kolejkę kierunków.

Strategie z lab4:

- `queue` — dorzucaj intencje i rób po kolei
- `replace` — każda nowa opcja zabija bieżącą. Przy częstym sensingu agent stoi i przelicza.
- `revise` — bieżącą puszczaj tylko gdy jest nieważna albo zysk przekracza próg (`SWITCH_MARGIN`). To jest zobowiązanie. Próg w trakcie marszu jest wyższy niż na postoju.

Biblioteka planów (PRS): plan ma warunek stosowalności i ciało z akcji oraz podcelów. U nas biblioteka jest mała i jawna: idź, podnieś, oddaj, wymień, eksploruj. Plan wybierany, nie wołany z solvera online.

Utility z lab4, liczona z **konfiguracji**, nie z zmierzonego lagu:

```text
decayPerStep = movement_duration / decayMs
oczekiwane = nagroda_plecaka + nagroda_paczki
             - (ile_niosę + 1) * decayPerStep * (kroki_do_niej + kroki_do_dostawy)
```

Przy 20 ms ten sam decay zjada mniej punktów na krok niż przy 50 ms, więc daleka paczka może się opłacać tylko na szybkiej mapie. Lag Wi-Fi wstawiony do tego wzoru kazał agentowi uznawać każdą paczkę za wygasłą.

Dwa dodatki, oba są jawnym EV z wykładu o przekonaniach:

- rywal nie dalej niż ja → licz ułamek nagrody (nie skreślaj jej do zera)
- inne paczki w promieniu kilku pól dodają ułamek, dopóki jest miejsce w plecaku

Wymiana przy pełnym plecaku to osobna opcja. Zysk musi pobić natychmiastową dostawę tego, co już niosę. Odkładana jest tylko najsłabsza, na polu **przed** celem. Szczegóły akcji są w `README.md`.

## 7. Planowanie

Model: stan, akcje, cel. Plan jest ciągiem akcji, zanim się go wykona. Klasycznie świat jest statyczny, w pełni obserwowalny, deterministyczny, a cel jest osiągalny skończonym ciągiem. Deliveroo łamie pierwsze dwa, więc plan jest ważny przez chwilę i trzeba go umieć wyrzucić.

STRIPS / PDDL: predykaty, akcje z precondition i effect, założenie świata zamkniętego (czego nie ma w stanie, tego nie ma). Domena jest do ponownego użycia, problem opisuje jedną instancję. Solver online (`editor.planning.domains`, `solver.planning.domains`) jest dobry jako ćwiczenie means-ends. Ma opóźnienie sieci i nie jest pętlą 20 ms.

Na siatce means-ends to graf:

- wierzchołek = kafelek
- krawędź = legalny krok, z uwzględnieniem strzałki, agenta i pchnięcia skrzyni
- waga = 1, a pchnięcie droższe, żeby wolna droga wygrała
- pchnięcie, po którym skrzynia zostaje w szyjce bez dalszego zjazdu, jest zakazane (zatyka mapę)
- wynik = **cała** lista kierunków, nie „pierwszy krok i licz od nowa”

Jedno przeszukanie od mojej pozycji (Dijkstra, koszty całkowite, kubełki). Osobno, od wszystkich dostaw wstecz, pole „kroków do najbliższej dostawy”. A* z `labExtra` jest szkicem z błędami składniowymi. Bierzemy ideę heurystyki, nie ten plik. Przy małych mapach sam Dijkstra i tak mieści się w milisekundach, byle nie odpalać go na każdym sensingu i na każdego rywala.

Szyjka (punkt artykulacji): usunięcie kafelka rozcina nieskierowany graf chodzalnych pól. Tam dwóch agentów czoło w czoło stoi w nieskończoność. Ustępuje ten z mniejszym `id`. Jeden krok w bok, drugi przechodzi.

Eksploracja, gdy nie ma opłacalnej paczki: spawner najdłużej niewidziany, z lekkim ciepłem tam, gdzie niedawno coś spadło. Losowy cel z labu przegrywa z każdym, kto pamięta spawnery.

## 8. LLM, pamięć, narzędzia

Agent LLM: model w pętli z pamięcią, narzędziami i możliwością zmiany planu. To nie jest jeden prompt.

Pamięć:

- krótka — kontekst bieżącego wywołania
- długa — zapis między zadaniami
- RAG — dobierz fragment z zewnątrz (leksykalnie BM25 albo embeddingiem) i wstaw do kontekstu

Długi kontekst nie zastępuje pamięci: jakość spada, gdy wszystko wrzucić naraz. Stąd kompresja, retrieval, pliki, wiki.

Narzędzia: model wybiera funkcję (ruch, podnieś, zapytaj o mapę), runtime ją wykonuje, wynik wraca jako obserwacja. ReAct przeplata myśl i akcję. Reflexion dopisuje, co poszło źle, i planuje jeszcze raz.

Na przedmiocie druga część projektu dokłada agenta LLM obok BDI: czyta cel po angielsku z czatu, woła narzędzia z katalogu na serwerze uczelni, może wymieniać przekonania z agentem BDI. LLM **nie** woła `emitMove` w pętli 20 ms. Gdy przyjdą misje `questionAnswer`, osobny nasłuch `msg` może odpowiedzieć, nie zatrzymując nóg.

Uczenie ze wzmocnieniem (lab 7, Snake) optymalizuje politykę z nagród. Nie jest sterownikiem tej gry: mapa i zasady zmieniają się między challenge’ami, a trening nie zdąży w 3–5 minut meczu.

## 9. Co z tego wynika na meczu

Jedna intencja naraz. Ścieżka policzona raz i wykonywana bez sensingu między krokami. Umysł budzi się, gdy cel padł, ruch odrzucono, albo minęło kilka `movement_duration`. Próg trzyma agenta przy robocie, którego już zaczął, dopóki zamiana nie jest wyraźnie lepsza.

Tempo czytamy z konfiguracji. Log `ms/move` (czas samego ack) ma być blisko limitu. Czas od wywołania do wywołania (`cycle`) pokazuje, czy między ackami doszło myślenie. Około 3 ms narzutu klienta jest budżetem. Reszta należy do serwera, czy to 50 ms, czy 20 ms.

Porażka ruchu: jeden oddech równy aktualnemu `movement_duration`, nowa ścieżka, po trzech porażkach tego samego celu kilka sekund cooldownu. Bez młócenia w ścianę (ostrzeżenia).

Czego ten agent świadomie nie robi w pierwszej wersji: PDDL online, LLM w ruchu, RL, energia, klucze, strzał, misje tekstowe.
