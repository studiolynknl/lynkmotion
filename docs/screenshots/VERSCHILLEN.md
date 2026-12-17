# Verschillen met het canvas

Lars, dit is de eindcontrole van Lynk Motion 0.3. In deze map staat elk scherm op 1440 × 900 en 1280 × 800, in het Nederlands (`-nl`) en het Engels (`-en`).

- De schermen van ronde 2 hebben een nummer, zoals in het canvas van ronde 2 (`01-start` tot en met `11-instellingen`). Scherm 12 (Engels) is `05-bewerken-...-en.png`.
- De schermen van ronde 3 beginnen met `r3-` en de code uit het canvas: `r3-01-instellingen-start`, `r3-02-wat-wil-je-maken`, `r3-03-claude-bewerkt`, `r3-05a-bewerken-chat-links` en `r3-07-exporteren`. Daarnaast zijn er drie extra: `r3-01-instellingen-opnieuw-proberen`, `r3-04-overdracht` en `r3-05a-gesproken-tekst`.

Per scherm staat hieronder wat anders is dan het canvas. **Opgelost** betekent dat het een vaste afspraak brak (kleur, contrast, klikvlakken, taal) en nu klopt. **Jouw keuze** betekent dat ik het zo heb gelaten en dat jij beslist.

## Wat voor alle schermen geldt

- De beelden zijn testbeelden (kleurbalken) in plaats van de getekende tuin. Namen, tijden en percentages zijn testgegevens.
- De antwoorden in de chat komen van een nagebootste Claude in de test, niet van de echte. Er is geen echte sleutel gebruikt. De teksten heb ik zo gekozen dat ze op het canvas lijken.
- De schermafbeeldingen komen uit de browser, dus zonder de vensterknoppen van Windows. In de app houdt de bovenbalk rechts 138 px vrij, net als het startscherm. Die twee lopen dus gelijk. Alleen `01-start` en `r3-01-instellingen-start` komen uit de app zelf.
- Op een paar schermen loopt een dun donker streepje over de hele breedte van de achtergrond, ter hoogte van de bovenkant van de video. Dat komt door de manier waarop de testbrowser de afbeelding maakt: een uitsnede van dezelfde plek, op hetzelfde moment, heeft het streepje niet. Ik heb het niet in de app zelf kunnen bekijken.
- **Jouw keuze:** achter de projectnaam staat een schuine streep, zonder pijltje. Het canvas heeft een rechte streep en een pijltje voor een menu.
- **Opgelost (ronde 2):** in de panelen Tekst, Ondertitels en Vormen stonden de namen en uitleg van stijlen, sjablonen en 3D-scènes in het Engels, één zelfs met een lang streepje. Ze staan nu in het Nederlands en het Engels.
- **Opgelost (ronde 2):** een paar knoppen waren te klein om goed aan te klikken: de knoppen bij een spoor (24 px), de keyframe-knop (28 px), de schakelaars (28 px hoog) en de zoomschuif in de tijdlijn (14 px hoog). Ze zijn nu minstens 32 px. De knoppen bij een spoor zie je ook echt groter. Als je over een spoor beweegt, bedekken ze meer van de spoornaam.

## 01 Start

- Rechtsboven staat nu ook de knop Instellingen, zoals in R3-01. Die opent op het tabblad AI-assistent (zie R3-01).
- De eerste beelden van projecten zijn wat wazig, omdat ze uit kleine voorbeeldbeeldjes komen.
- Een project zonder beeld krijgt een grijs vlak met een icoon, en zonder duur alleen "9:16".
- De zin onder "Je projecten" is iets kleiner (15 px in plaats van 16 px). Het ontwerpsysteem heeft geen tekststijl van 16 px.

## 02 Wat wil je maken? (nog leeg)

- "Klaar voor Claude" is vervangen door "Wat wil je maken?" (R3-02). Dit is dat scherm in een nieuw project, zonder beelden en zonder sleutel. Met beelden en een getypte vraag staat het onder R3-02.
- Zonder beelden is de achtergrond effen donker. Het glazen vlak rechts zie je dan ook al, zwak (zie R3-02).

## 03 Claude bewerkt (een andere AI-app)

- Dit is het scherm als een AI-app van buiten (via "Andere AI-app koppelen") je video bewerkt. Zoals je hebt besloten, staat dan de voortgangskaart van ronde 2 naast de video, en niet de chat. Hoe het eruitziet met de chat in de app, staat onder R3-03.
- Naast de regel onderaan staat de link "Toch zelf bewerken". Die zat al in de afspraken, maar staat niet in het canvas.
- **Jouw keuze:** rechtsboven staat ook de knop Instellingen. In het canvas staat daar alleen "Claude is bezig". Dat geldt ook voor R3-03.
- De video is iets smaller: 296 px in plaats van 330 px.

## 04 Overdracht

- Het canvas speelt dit scherm af als prototype. De schermafbeelding is halverwege genomen: de panelen schuiven er net in. De tijden zijn eerder gelijkgezet met het prototype.
- De inspector schuift er nu in op zijn nieuwe hoogte: even hoog als de video (zie 05). Op `r3-04-overdracht` zie je dezelfde overdracht na een antwoord in de chat, met het chatpaneel erbij.
- Met Rustige beweging (instelling of systeem) schuift en groeit er niets. Er zijn alleen vervagingen van hooguit 300 ms. Ik heb dat bij alle panelen en vensters gecontroleerd.

## 05 Bewerken en 12 Editing (Engels)

- Bovenaan de gereedschapsbalk staat nu "Claude", met een streepje eronder (R3-05A). Hier is de chat dicht.
- **Jouw keuze:** rechts staat de volledige inspector (Timing, Tekst, Stijl, Plaats en vorm, Animatie), met tabbladen Eigenschappen en Gesproken tekst. Het canvas toont een eenvoudige Tekst-inspector met lettertype, grootte, vijf kleuren, Verschijnen en Verdwijnen, Boven, Midden of Onder en "Tekst verwijderen".
- **Jouw keuze:** rechtsboven in de inspector staat de clipcode ("c_text"). Die is bedoeld om in een opdracht aan Claude te gebruiken.
- **Jouw keuze:** onder de video staat een balk met Veilige zone, Bijsnijden, Gezichten en Passend. Daardoor is de video kleiner: 270 × 480 in plaats van 300 × 533.
- De inspector is nu precies even hoog als de video en staat ernaast, boven en onder gelijk (ronde 3, punt 3.6). Langere inhoud scrolt binnen de inspector. Zie R3-05A voor het verschil met het canvas.
- **Jouw keuze:** in de tijdlijn staan extra knoppen: rimpelbewerking, Stiltes weghalen, beeld terug en vooruit, Videospoor en Geluidsspoor.
- De sporen volgen het project, dus volgorde en aantal hangen af van wat erin zit.
- Het selectiekader ligt precies om de tekst. In het canvas zit er 6 px ruimte omheen, met ronde hoeken.
- Het notitiekaartje staat rechtsboven op de video, met "Voor Claude" in gewone letters. In het canvas staat het naast de titel, in hoofdletters.

## 06 Bewerken 4:5

- De video is 308 × 386 op 1280 × 800. In het canvas is hij 420 px breed, maar dan valt hij onder de tijdlijn.
- **Jouw keuze:** in vensters smaller dan 1440 px toont "Notitie voor Claude" alleen het icoon, zodat de tijdlijnknoppen passen. Het canvas toont op 1280 × 800 de hele tekst.
- Verder als scherm 05.

## 07 Exporteren

- Er staan nu negen platforms, in de volgorde van R3-07 (zie daar).
- **Opgelost (ronde 2):** de grijze uitleg op een gekozen kaart ("9:16") en een gekozen kwaliteit ("aanbevolen") had te weinig contrast (4,0 tot 4,4 op 1, minimaal is 4,5). Dat zat ook in het canvas. Die tekst is nu lichter grijs (7 op 1). Je hebt dat in ronde 3 bevestigd.

## 08 Bezig met exporteren

- **Jouw keuze:** er is geen knop Stoppen, want de app kan een export nog niet afbreken. Je kunt het venster wel sluiten. De export loopt dan door.
- Er staat geen tijdsinschatting ("Nog ongeveer 40 seconden"), alleen "Je kunt ondertussen verder kijken."
- In de bovenbalk staat "Exporteren 32%". Ook in het kleinste venster (1100 px breed) past dat op één regel, wordt er niets afgekapt en blijven Ongedaan maken en Opnieuw in het midden staan.

## 09 Export klaar

- In de browser is de hoofdknop "Downloaden". In de app is dat "Map openen", zoals in het canvas.
- **Jouw keuze:** de bestandsnaam wordt automatisch gemaakt ("mijn-tuin-instagram-reels-2026-12-16T...mp4") en loopt over twee regels. In het canvas staat "Mijn tuin.mp4".
- De map is de projectmap › exports, niet "Video's › Lynk Motion".
- De zin noemt het platform voluit: "op Instagram Reels plaatsen".

## 10 Claude koppelen

- Je opent dit nu via Instellingen › AI-assistent › Andere AI-app koppelen › Koppelen. Het venster zelf is gelijk aan het canvas. Alleen de achtergrond is effen, zoals bij scherm 02.

## 11 Instellingen

- Instellingen heeft nu twee tabbladen: Algemeen (dit scherm) en AI-assistent (zie R3-01). Binnen een project opent het op Algemeen.
- "Automatisch bijwerken" staat er alleen in de app, niet in de browser.
- "Compatibele weergave" staat er alleen in de Windows-app, onder "Automatisch bijwerken", en staat standaard uit. Het is nieuw na 0.3.0: met DisplayLink-docks en USB-schermen gaan de schermen anders even op zwart als Lynk Motion opent of sluit. Na omzetten staat eronder "Werkt na herstarten." met de knop "Nu herstarten".
- **Jouw keuze:** Veilige zones is één schakelaar voor alle platforms. Het controleblad noemt "instelbaar per platform".

## R3-01 Instellingen vanaf het startscherm

- Gelijk aan het canvas: tabblad AI-assistent, Claude gekozen, de sleutel als "sk-ant-••••••••••3f9a" met Wijzigen, "Werkt. Bewaard op deze computer.", de zin over betalen met de link, en "Andere AI-app koppelen".
- De projecten achter het venster zijn testprojecten. De lime knop "Nieuw project" zie je gedimd achter het venster, net als in het canvas.
- `r3-01-instellingen-opnieuw-proberen` laat zien wat er gebeurt als de app de sleutel de eerste keer niet kan nakijken (in een project, in de browser): "Dat lukte niet. Probeer het nog eens." met de knop Opnieuw proberen. Er staat dan geen "Sleutel controleren…" naast. Dit scherm staat niet in het canvas.

## R3-02 Wat wil je maken?

- Links haar drie video's, rechts de vraag met "Beginnen" als enige lime knop, de vier ideeën en "Zelf beginnen". Achter het scherm staat haar eigen beeld, vervaagd.
- **Jouw keuze:** de rechterkolom staat op een glazen vlak met een zichtbare rand. Ook zonder beelden is dat vlak zwak te zien (scherm 02). In het canvas staat de tekst los op de achtergrond. Ik heb het vlak gehouden omdat de tekst anders over fel beeld niet genoeg contrast heeft (AA).
- Bovenin staat "/ Mijn tuin" in plaats van "Mijn tuin" met een pijltje (zie "Wat voor alle schermen geldt").
- De video's zijn 0:06 lang en heten `.mp4`, waar het canvas ook een `.mov` toont.

## R3-03 Claude bewerkt (de chat in de app)

- De video staat naast de chat. In het antwoord staat het plan: de lime balk, "Stap 3 van 6" en de stappen. Bovenin staat "Claude is bezig", onderaan "Toch zelf bewerken".
- **Jouw keuze:** bij "Stap 3 van 6" staat 33%, met de balk op een derde. Het canvas toont 40%, maar dat past niet bij stap 3 van 6. Ik reken met de stappen die klaar zijn: 2 van 6.
- **Jouw keuze:** rechtsboven staat ook de knop Instellingen (zie 03).
- De onderste regel van de chat ("Claude is bezig. Je kunt ondertussen meekijken.") en de stopknop zijn gelijk aan het canvas.
- Op de video staan nog geen ondertitels in beeld, omdat de afspeelpositie op 0:00 staat.

## R3-05A Bewerken met de chat links

- De chat is een glazen paneel tussen de gereedschapsbalk en de video. Claude staat bovenaan de balk. Het tweede antwoord heeft "Ongedaan maken". Bij het eerste antwoord staat die knop uit, met "Je hebt daarna nog iets veranderd", zoals je hebt besloten. De verzendknop is wit (hier grijs, omdat het veld leeg is); Exporteren is de enige lime knop.
- **Opgelost:** op 1280 × 800 zweeft de chat over het podium, en daaronder verdwenen de knoppen onder de video. Op 1280 × 800 bleef van "Veilige zone" maar 5 px zichtbaar; in het kleinste venster (1100 × 700) lagen "Veilige zone" en "Bijsnijden" helemaal onder de chat. Een knop die je met Tab bereikt, mag niet helemaal verborgen zijn (WCAG 2.4.11). Als de chat zweeft, staat die balk nu midden in het deel van het podium dat vrij is, en in een smal venster op twee regels. Daar is een test voor.
- **Jouw keuze:** een antwoord dat klaar is, houdt zijn plan (de kaart met alle stappen afgevinkt, zie `r3-04-overdracht`). In het canvas staat bij "Klaar. Ik heb..." alleen tekst.
- **Jouw keuze:** het invoerveld van de chat is twee regels hoog.
- **Jouw keuze:** de chat wordt 320 px smal in vensters onder 1440 px en bij 4:5-projecten, maar ook bij 1:1- en 16:9-projecten, niet alleen bij 4:5.
- **Jouw keuze:** als de chat zweeft (inspector open in een smal venster), bedekt hij een deel van de video. Bij 4:5 en 16:9 op 1280 × 800 is dat een flink stuk, en in het kleinste venster (1100 × 700) ongeveer de helft van een 9:16-video. De afspraken staan dat toe: de video houdt zijn maat. Een andere mogelijkheid is de video zelf naar rechts te schuiven, naast de chat. Zeg het als je dat wilt.
- **Jouw keuze:** op 1440 × 900 loopt de inspector van 72 tot 552 px, even hoog als de video. In R3-05A loopt hij van 73 tot 605 px. Het verschil komt van de balk met Veilige zone, Bijsnijden, Gezichten en Passend onder de video.
- **Jouw keuze:** het streepje onder Claude in de gereedschapsbalk is 44 px breed (40 px in het canvas).
- **Opgelost op jouw verzoek:** bij liggende en vierkante video's is de inspector minstens 384 px hoog. Dan passen de tabbladen, de clipnaam en de eerste rijen eigenschappen zonder scrollen. Is de video lager, dan is de inspector hoger dan de video en staat hij er verticaal midden naast; dat gebeurt bij 16:9 op 1440 × 900 met de chat open (video 360 px hoog). Bij 9:16 op 1440 × 900 en 1280 × 800 verandert er niets. Daar zijn tests voor.
- **Jouw keuze:** als ChatGPT gekozen is, staat in de bovenbalk "ChatGPT is bezig" terwijl hij werkt, en heet het item in de balk "ChatGPT".
- De ideeën onder het antwoord ("Maak een kortere versie", "Andere muziek", "Ondertitels groter") zijn gelijk aan het canvas.
- De Tekst-inspector is de volledige inspector, zoals bij 05.
- `r3-05a-gesproken-tekst` toont het tabblad Gesproken tekst in de kortere inspector. Het scrolt binnen de inspector: op 1280 × 800 is de inhoud 519 px hoog in 332 px, op 1440 × 900 519 px in 426 px. De pagina zelf scrolt niet. **Jouw keuze:** de uitleg en de knop "Selectie knippen" scrollen mee weg. Ze kunnen ook vast bovenin blijven staan.

## R3-07 Exporteren

- Negen kaarten in drie rijen, in de volgorde van het canvas, met Instagram Reels en Gebalanceerd gekozen.
- **Jouw keuze:** de kaarten zijn 76 px hoog (72 px in het canvas).
- **Jouw keuze:** in het Engels heet de laatste kaart "Custom" met "Choose it all yourself".
- Lengte en geschatte grootte zijn testgegevens (0:18 en ongeveer 9 MB in plaats van 0:38 en 20 MB).

## Nog open, buiten deze schermen

- De spoornamen in de tooltip ("V1 · Main") zijn Engels. Ze komen uit het projectbestand.
- Bij de tekststijl Label is het voorbeeld "Aa" zwart op donker, omdat het gele vak niet in het voorbeeld staat.
- De menu's van de app en de vensters om een map te kiezen zijn nog Engels.
- Sneltoetsen staan nog niet in de hulp (controleblad, scherm 13).
- De Mac-app voor Apple silicon is nog niet getest op een Mac met Apple silicon. Dat doe jij als eerste.
