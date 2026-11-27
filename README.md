# png-squeeze

![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yudhisutawan77/makefun-png-squeeze/rank.svg)
![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yudhisutawan77/makefun-png-squeeze/reward.svg)

Squeeze 1280x720 screenshots into the smallest lossless PNG. Entry for the
[make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127)
`png-squeeze-01-run-20261127`.

## How it works

`main.ts` (Node 22, no dependencies beyond Node's built-ins) reads
`/input/<id>/image.png` for `i001`..`i008` and writes the recompressed PNG to
`/output/<id>/image.png`:

1. **Own PNG decoder** — parses IHDR/IDAT, inflates the zlib stream and
   undoes row filters, expanding the stored RGBA input.
2. **Image analysis** — counts distinct colours, detects all-grey and
   all-opaque images, and finds a single fully-transparent colour usable as a
   tRNS key (only when no pixel carries partial alpha — soft shadows rule
   the key out).
3. **Form selection** — palette (by count and by luminance, transparent
   entries first), grey, grey+alpha, RGB, RGBA, and RGB/grey with a tRNS key.
4. **Filter search** — fixed filters, minimum-sum and fewest-pairs per-row
   choices, plus a brute-force per-row choice weighed by real deflate cost;
   forms are screened with zlib and the best stream is kept.
5. **Own deflate engine** — lazy LZ77 matching over hash chains, cost-based
   match choice, a dynamic-programming optimal parse (used on filtered
   channel streams, where it wins), and per-block dynamic Huffman codes with
   several block sizes tried. The smallest of zlib level 9 and the own
   engine wins each instance.
6. **Own PNG writer** — only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8.

Deterministic: every choice is made by comparing byte counts. No clock,
no randomness, no environment value influences the output bytes, and the
amount of search work is fixed per image.

## Practice results

Practice set score **718,210** (house baseline fixed-paeth: 420,399),
all 8 instances answered, two runs byte-identical, ~27 s per run locally.
See `BUILD-REPORT.md` for the per-instance numbers.
