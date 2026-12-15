# Mainframe Commander

- Læs README.md og relevante dele af docs/ før ændringer. Se CHANGELOG.md for udgivet adfærd og package.json for VS Code-kommandoer og scripts. Kontrollér Git-status. Skriv kode og kommentarer på engelsk. Brug CRLF med de filspecifikke undtagelser i .gitattributes.
- Følg CI ved installation i et nyt checkout. Sæt MQIJS_NOREDIST=true under `npm ci`. Kør `npm run typecheck`, `npm test` og `npm run build` ved kodeændringer. `npm run watch` er vedvarende.
- Undersøg begge paneler og datatab ved ændringer i overførsel, omdøbning og sletning. Brug lokale fixtures. Værtsprøver med `npm run test:host` kræver et aftalt testmiljø og en valgt profil. Medtag aldrig legitimationsoplysninger i testdata eller rapporter.
- `npm run vsix` bygger lokalt og kan erstatte en tidligere pakke. Bevar eksisterende pakker, kontrollér .vscodeignore, åbn VSIX og kontrollér den pakkede credential manager. Publicér kun efter aftale.
- Brug Git og verificerede prøver til overdragelse. Opdatér README.md og CHANGELOG.md, når den brugerrettede adfærd ændres.
