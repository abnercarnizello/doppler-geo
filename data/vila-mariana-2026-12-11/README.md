# Trilhas ADS-B: Vila Mariana (São Paulo), 2026-12-11

- Cobertura: 23:23:13Z a 23:33:37Z (20h23 a 20h33 de Brasília). Nada antes nem depois.
- Fonte: captura ao vivo da API v2 do adsb.lol, raio de 25 nm em torno de -23.589, -46.634,
  uma amostra a cada 5 s (120 amostras; a captura foi interrompida por erros do provedor
  aos 10 min, antes dos 20 min pedidos).
- Normalizado com `doppler-lab normalize-adsb --format capture --max-gap 30 --conflicts quarantine`,
  limites (S W N L) -24.05 -47.10 -23.13 -46.17.
- `geographic.csv`: 24 segmentos de 24 aeronaves, 1316 pontos, altura geométrica (WGS84).
  Posições em solo, MLAT/TIS-B e com idade > 3 s foram excluídas.
- `summary.json`: auditoria da normalização.

Dados de aeronaves: adsb.lol, ODbL 1.0 (https://opendatacommons.org/licenses/odbl/1-0/),
licença separada do código MIT deste repositório.
