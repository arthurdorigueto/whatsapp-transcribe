# Modelos de transcrição para português (benchmark CPU)

**Data:** 2026-12-09
**Alvo:** extensão de navegador (Chrome/Firefox), transcrição 100% local de
mensagens de voz do WhatsApp Web, CPU apenas (sem GPU/Metal).
**Motor:** [`transcribe.cpp`](https://github.com/handy-computer/transcribe.cpp)
commit `fcdf11ce` (release 0.6.0), o mesmo motor do app Handy e o candidato
natural para a versão WebAssembly.
**Catálogo:** `@handy-computer/models` 0.5.0.
**Máquina:** Apple M4, 10 núcleos, 16 GB, macOS 27.0.1 — resultados nativos,
não WASM.

## TL;DR

**Default recomendado: `cohere-transcribe-2.0-nano` (Q8_0, 528 MB).**

- Melhor WER do teste: **3,0%** (vs. 4,3% do segundo colocado).
- Mais rápido em 1 thread: **10,6x** o tempo real; 27,7x com 10 threads.
- Menor pico de memória entre os modelos com WER abaixo de 5%: **646 MB**.
- Carrega em ~17 ms e já devolve texto com pontuação e maiúsculas.
- Licença Apache-2.0 segundo o catálogo.

**Lista curta:**

| Papel | Modelo | Por quê |
| --- | --- | --- |
| Default | Cohere Transcribe 2 Nano Q8_0 | Melhor acurácia, velocidade e memória; Apache-2.0 |
| Alternativa | Parakeet TDT 0.6B v3 Q8_0 | 4,6% WER, 6,3x em 1 thread, outra família (CC-BY-4.0) |
| Leve / baixa memória | Whisper Base Q8_0 | 85 MB, 176 MB RSS, 8,7% WER, 5,8x em 1 thread |
| Observar (streaming) | Nemotron Labs Unified ASR 0.6B | 4,3% WER, streaming, mas 1,2 GB RSS e licença "other" |

**Não recomendo:** Whisper Tiny (22% WER), Qwen3-ASR 0.6B (lento e 1,3 GB),
Parakeet Ultra (ficou atrás do v3 neste teste) e Whisper Small (1,7x em
1 thread é pouco para tempo real no navegador; o Cohere domina).

> Os números são de voz **sintética** do `say`. Servem para ordenar modelos,
> não para prever WER em áudios reais de WhatsApp. Ver “Limitações”.

## Metodologia

### Corpus

- 6 frases em português brasileiro informal, escritas à mão (pedidos,
  desculpas, chuva/trânsito, combinados), com “tipo assim”, “hein”, “meu”,
  “tô”, “pra” etc.
- 3 perfis de “falante”, todos derivados da voz `Luciana` do macOS: taxa
  normal (175 wpm), aguda (165 wpm, pitch +9%) e grave (185 wpm, pitch −10%).
  O `say` não tem outra voz pt-BR inteligível nesta máquina (ver limitações).
- 3 condições por frase/perfil:
  - `clean`: apenas ida e volta Opus (mono, 48 kHz, 24 kb/s) → WAV 16 kHz;
  - `noisy`: ruído rosa (amplitude 0.045) misturado antes do encode;
  - `fast`: `atempo=1.25` antes do encode.
- **54 clipes, 316 s, 909 palavras de referência.** O manifesto guarda texto,
  falante, condição, duração e SHA-256 do Opus. Nenhuma gravação pessoal foi
  usada ou lida.

O encode Opus é importante: o WhatsApp usa Opus em contêiner Ogg, e artefatos
do codec mudam o WER. O corpus é gerado em `tools/bench/corpus/` e não é
commitado; os textos estão em `tools/bench/generate_corpus.py`.

### Execução

Para cada modelo:

1. Download do GGUF do Hugging Face na revisão fixada e verificação de
   SHA-256 contra o catálogo.
2. Build CPU-only (`TRANSCRIBE_METAL=OFF`) e `--backend cpu` sempre.
3. Um batch com todos os 54 clipes, `-l pt`, greedy, 10 threads; repetição
   com 1 thread.
4. WER por clipe, condição e total; tempo de computação por clipe
   (`mel_ms + encode_ms + decode_ms`, sem carregamento); pico de RSS via
   `/usr/bin/time -l`; tempo de carga lido do cabeçalho do batch.
5. O GGUF é apagado depois da execução (limite de disco), exceto com
   `--keep-models`.

Velocidade = `segundos_de_áudio / segundos_de_computação` (maior é melhor).
RTF = `segundos_de_computação / segundos_de_áudio` (menor é melhor).

### WER

Normalização: NFC, `casefold`, letras e dígitos mantidos, todo o resto vira
separador; acentos **preservados** (portanto `voce` ≠ `você`). WER é
Levenshtein de palavras (substituição + deleção + inserção) dividido pelo
total de palavras de referência, agregado sobre os 54 clipes — não é média
de WERs por clipe. Uma palavra de erro ≈ 0,11 ponto percentual.

## Resultados

Q8_0 em todos. Ordenado por WER total.

| Modelo | Params | Arquivo | WER | clean / noisy / fast | 10 threads | 1 thread | RTF 1t | Carga | Pico RSS |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| **Cohere Transcribe 2 Nano** | 456M | 528 MB | **3,0%** | 3,3 / 2,6 / 3,0% | 27,7x | **10,6x** | 0,094 | 17 ms | **646 MB** |
| Nemotron Labs Unified ASR 0.6B | 627M | 740 MB | 4,3% | 4,6 / 3,0 / 5,3% | 17,4x | 7,6x | 0,131 | 58 ms | 1206 MB |
| Parakeet TDT 0.6B v3 | 627M | 740 MB | 4,6% | 5,6 / 2,3 / 5,9% | 21,6x | 6,3x | 0,158 | 68 ms | 1219 MB |
| Parakeet Ultra | 627M | 740 MB | 6,2% | 7,3 / 3,3 / 7,9% | 20,1x | 6,4x | 0,155 | 69 ms | 1216 MB |
| Qwen3-ASR 0.6B | 782M | 850 MB | 7,4% | 7,3 / 7,6 / 7,3% | 5,9x | 3,2x | 0,317 | 52 ms | 1294 MB |
| Whisper Small | 242M | 270 MB | 7,9% | 7,6 / 6,6 / 9,6% | 5,7x | 1,7x | 0,604 | 15 ms | 450 MB |
| Whisper Base | 73M | 85 MB | 8,7% | 7,6 / 6,6 / 11,9% | 12,6x | 5,8x | 0,173 | 13 ms | 176 MB |
| Whisper Tiny | 38M | 46 MB | 22,1% | 19,8 / 18,8 / 27,7% | 12,2x | 11,7x | 0,085 | 12 ms | 124 MB |

Erros absolutos sobre 909 palavras (substituições + inserções + deleções):
Cohere 19 + 8 + 0; Nemotron 25 + 14 + 0; Parakeet v3 31 + 11 + 0; Ultra
47 + 9 + 0; Qwen3 59 + 7 + 1; Whisper Base 50 + 22 + 7; Whisper Small
44 + 26 + 2; Tiny 167 + 22 + 12.

### Validação contra o catálogo

O catálogo publica WER em FLEURS pt (normalização diferente, portanto os
valores absolutos não são comparáveis). A **ordem** bate bem:

| Modelo | FLEURS pt (catálogo) | Este corpus |
| --- | ---: | ---: |
| Cohere Transcribe 2 Nano | 4,16% | 3,0% |
| Parakeet TDT 0.6B v3 | 4,96% | 4,6% |
| Qwen3-ASR 0.6B | 6,57% | 7,4% |
| Whisper Small | 7,65% | 7,9% |
| Whisper Base | 13,91% | 8,7% |
| Whisper Tiny | 24,07% | 22,1% |

As diferenças são esperadas: FLEURS é leitura de notícias, este corpus é fala
informal sintética e menor. O fato de a ordenação e a distância entre
Whisper Tiny e os demais se repetirem dá confiança ao harness.

## Análise por modelo

### Cohere Transcribe 2 Nano (recomendado)

- 3,0% WER, o melhor total e o melhor no clean; no noisy o Parakeet v3
  fica 0,3 pp à frente, com o dobro de memória.
- Entre os modelos precisos, é o que melhor combina pontuação, maiúsculas e
  números por extenso (“umas **nove** horas” onde a referência dizia “9 horas”).
  Isso importa para exibir a transcrição no WhatsApp, mesmo que o WER ignore
  caixa e pontuação.
- 27,7x/10,6x tempo real e 646 MB de pico: o mais leve dos precisos.
- Carga de 17 ms — bom para abrir o popup e transcrever sob demanda.
- 456M parâmetros, 528 MB Q8_0; licença Apache-2.0 no catálogo.
- Sem streaming. Para mensagens de voz gravadas isso não é limitação.
- O CLI tem `--style clean` para remover hesitações e repetições; o
  benchmark usou o padrão `verbatim`, que preserva “tipo assim”, “é” etc.

### Nemotron Labs Unified ASR 0.6B

- 4,3% WER, 17,4x/7,6x, 1,2 GB RSS. Suporta streaming e timestamps.
- Boa opção futura se a extensão for transcrever ao vivo; hoje o custo de
  memória é o dobro do Cohere sem ganho de acurácia.
- Licença “other” no catálogo (verificar o card antes de embarcar).

### Parakeet TDT 0.6B v3 / Ultra

- v3: 4,6% WER, 21,6x/6,3x, 1,2 GB. Rápido e sem pontuação; normaliza
  contrações (“tá” → “está”), o que conta como erro porque a referência é
  informal.
- Ultra: 6,2% WER neste corpus, apesar do catálogo dar a mesma acurácia do
  Cohere em FLEURS. Com 54 clipes não dá para separar v3 e Ultra; ambos
  ficam atrás do Cohere e gastam ~1,2 GB.
- CC-BY-4.0: exige atribuição.

### Qwen3-ASR 0.6B

- 7,4% WER, 5,9x/3,2x, 1,3 GB, 850 MB de arquivo. Texto sem pontuação e
  minúsculo em vários clipes. Não compensa o download e a memória.

### Whisper Small / Base / Tiny

- Small: 7,9% WER e boa pontuação, mas **1,7x em 1 thread** (RTF 0,60). Em
  WASM single-thread deve ficar perto ou abaixo de tempo real. 450 MB RSS.
- Base: 8,7% WER, 5,8x em 1 thread, 176 MB. Melhor relação
  acurácia/memória entre os pequenos; bom fallback.
- Tiny: 22,1% WER. Inutilizável para mensagens reais; o ganho de tamanho não
  paga a perda.

## Recomendação para a extensão

1. **Default:** Cohere Transcribe 2 Nano Q8_0. Melhor acurácia, mais rápido
   em 1 thread, 646 MB, Apache-2.0.
2. **Alternativa:** Parakeet TDT 0.6B v3 Q8_0 para quem quiser outra família
   ou precisar de timestamps; aceitar ~1,2 GB e CC-BY-4.0.
3. **Modo leve:** Whisper Base Q8_0 (85 MB) para conexões lentas ou
   dispositivos com pouca memória; 8,7% WER é aceitável para recados curtos.
4. **Streaming futuro:** acompanhar o Nemotron Unified; hoje a memória não
   justifica.

Antes de fechar, medir o Cohere no build WASM real (1 thread, sem SIMD
threads): os multiplicadores nativos são um teto, não uma promessa. O pico
RSS nativo de 646 MB também precisa ser confirmado dentro do limite de
memória do navegador.

## Limitações

- **Uma única voz subjacente.** Só `Luciana` é inteligível via `say` nesta
  máquina; as vozes novas (Eddy, Flo, Reed, Sandy, Shelley…) emitem fonemas
  embaralhados e a variante “Enhanced” tokeniza de forma estranha. Os outros
  dois perfis são a mesma voz com pitch/taxa alterados. Não há sotaques
  regionais, idades ou vozes masculinas reais.
- **TTS é limpo demais.** Sem gagueira, sobreposição de fala, ruído de
  ambiente real, microfone de celular ruim, perda de pacotes ou compressão
  dupla. O WER real será maior.
- **Amostra pequena.** 6 frases, 909 palavras, 54 clipes. Uma palavra vale
  0,11 pp; diferenças de 1–2 pp entre modelos não são estatisticamente
  significativas. O corpus serve para ranking, não para intervalos de
  confiança.
- **Ruído e velocidade artificiais.** O `noisy` é ruído rosa estacionário e
  o `fast` é `atempo`, não fala acelerada natural. Em alguns modelos o noisy
  saiu melhor que o clean — artefato da amostra.
- **Sem streaming/VAD.** Todos os modelos transcreveram o clipe inteiro;
  latência de primeira palavra, VAD e transcrição incremental não foram
  medidas.
- **Nativo, não WASM.** Os tempos são do CLI em M4. O build do navegador
  (WASM, single-thread, sem GPU) será mais lento; a ordem deve se manter, os
  multiplicadores não.
- **Memória nativa.** Pico de RSS do processo CLI no macOS; o consumo no
  navegador (modelo + runtime + buffers) precisa ser medido à parte.

## Reprodução

```sh
# build CPU-only
CACHE=~/projects/whatsapp-transcribe/.cache/model-bench
git clone --depth 1 https://github.com/handy-computer/transcribe.cpp "$CACHE/transcribe.cpp"
cmake -S "$CACHE/transcribe.cpp" -B "$CACHE/transcribe.cpp/build" \
  -DCMAKE_BUILD_TYPE=Release -DTRANSCRIBE_METAL=OFF -DTRANSCRIBE_BUILD_TESTS=OFF
cmake --build "$CACHE/transcribe.cpp/build" -j

# corpus + benchmark
python3 tools/bench/generate_corpus.py --out tools/bench/corpus
python3 tools/bench/run_bench.py \
  --cli "$CACHE/transcribe.cpp/build/bin/transcribe-cli" \
  --cache-dir "$CACHE/models" --out tools/bench/results
```

Detalhes, opções e tabela gerada: `tools/bench/README.md` e
`tools/bench/results/results.md`. Números compactos:
`tools/bench/results/summary.json`. Saídas por clipe não são commitadas;
podem ser regeneradas com o comando acima.
