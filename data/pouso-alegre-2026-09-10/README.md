# Trilhas ADS-B: Pouso Alegre (MG), 2026-09-10

- Janela: 15:01:00Z a 15:31:00Z (gravação às 12h06 de Brasília = 15:06Z, com margem).
- Limites (S W N L): -22.60 -46.35 -21.85 -45.55.
- Fonte: arquivo diário aberto do adsb.lol, release `v2026.09.10-planes-readsb-prod-0`
  de `adsblol/globe_history_2026`, filtrado e normalizado com
  `doppler-lab normalize-adsb --format readsb-trace --max-gap 30 --conflicts quarantine`.
- `geographic.csv`: 9 segmentos de 6 aeronaves, 599 pontos, altura geométrica (WGS84).
- `summary.json`: auditoria da normalização (contagens, segmentos, hashes).

Todas as aeronaves com posição ADS-B na janela estavam entre ~11.000 e ~39.000 ft.
Não há tráfego baixo registrado; isso pode ser ausência real ou falta de cobertura
de receptores em baixa altitude na região.

Dados de aeronaves: adsb.lol, ODbL 1.0 (https://opendatacommons.org/licenses/odbl/1-0/),
licença separada do código MIT deste repositório.
