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
   reverses all five row filters, expanding any colour type to RGBA.
2. **Image analysis** — counts distinct colours, detects all-grey and
   all-opaque images, and finds a single fully-transparent colour that can
   be keyed with `tRNS` instead of an alpha channel. Fully transparent
   pixels keep their exact RGB values, as the rules require.
3. **Form reduction** — at most 256 colours becomes a palette PNG (colour
   type 3, transparent entries first, tried in most-used-first and
   luminance order); grey images become type 0/4; otherwise RGB/RGBA
   (type 2/6, with a `tRNS` key when one exists).
4. **Adaptive filtering** — every form is screened with fixed filters,
   the minimum-sum and fewest-pairs heuristics, and per-row brute force
   (each trial row compressed with zlib level 4 after the 32 KiB already
   written). Candidates are weighed at zlib level 6; the best two get a
   level 9 run (default and filtered strategies) and the smallest file wins.
5. **Own PNG writer** — only IHDR, PLTE, tRNS, IDAT and IEND chunks, with
   correct CRCs, bit depth 8, not interlaced.

Everything is deterministic: every choice is made by comparing byte counts,
never by the clock or any random source, so two runs produce byte-identical
output.

## Practice results (kit grade-local, driver process)

| instance | theme | bytes | points / 1000 |
|----------|-------|-------|---------------|
| i001 | flat  | 12,496  | 718.37 |
| i002 | rich  | 52,273  | 700.44 |
| i003 | alpha | 108,156 | 665.04 |
| i004 | grey  | 106,248 | 692.44 |
| i005 | flat  | 16,552  | 742.25 |
| i006 | rich  | 178,840 | 689.89 |
| i007 | alpha | 60,890  | 701.87 |
| i008 | grey  | 24,900  | 714.08 |

Total score **703,048** (house baseline fixed-paeth: 420,399). All 8
instances answered, `passed=1`. One run takes ~15 s for the set of 8 on
this machine (limit: 60 s).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
