# Build report — png-squeeze-01-run-20261127

Entry: `main.ts` in this directory (Node 22, built-ins only).

## Practice set score (kit scorer, `program/scorer/score.ts`)

| instance | theme | output bytes | points (x1000) | scale bytes |
|----------|-------|-------------|----------------|-------------|
| i001 | flat | 12,420 | 722,110 | 13,547 |
| i002 | rich | 51,259 | 712,719 | 55,063 |
| i003 | alpha | 100,531 | 712,150 | 107,892 |
| i004 | grey | 103,494 | 709,052 | 110,521 |
| i005 | flat | 16,552 | 742,251 | 18,669 |
| i006 | rich | 170,692 | 719,205 | 185,295 |
| i007 | alpha | 60,935 | 701,404 | 64,285 |
| i008 | grey | 24,389 | 726,791 | 26,807 |
| **total** | | **539,281** | **718,210** | **581,179** |

- `passed = 1`, `answered = 8/8`. Every output is pixel-exact (scorer: "exact").
- **House baseline control** (kit `baselines/fixed-paeth/main.ts`, same
  practice set, same scorer): **420,399** — per instance 98,174 / 606,962 /
  670,343 / 369,051 / 256,428 / 600,987 / 522,608 / 238,641. This entry beats
  it by **297,811 points (+71%)**.
- Reference compressor is ~788,000 and oxipng `-o max -Z --nb` ~801,000 on
  the kit's example sets; this entry is below both. The remaining gap is in
  the deflate: a full zopfli-grade optimal parse with adaptive block
  splitting would be needed to close it, and was not reached in this build.

## Execution time

- ~26.8 s per full run of 8 instances, locally (this VM, single-threaded
  Node). Two consecutive runs: 26.8 s and 26.8 s. Wall budget is 60 s;
  the work per image is fixed (no clock-based cutoffs), so the time does not
  depend on the machine's speed for correctness, only for the wall budget.

## Determinism (two runs, byte-identical outputs)

sha256 of `/output/<id>/image.png`, run 1 == run 2 for all 8 instances:

- i001 `8fc66f4e91fc3769e583ba6a7db3bc7d5995a30eb1a3068f08fd17269f42c9a6`
- i002 `df53ede47fe91a8f4e4df6e8a6923f22a0623c9cd669bb0bfc5cbc72a074fec7`
- i003 `ba5d12b7188759cb49f32d7b7c24f9e6b3bfacb1889e467fc5165bc941245ac5`
- i004 `8bb8b53dc81bf72ed657aa27f8d6009aa0370688633c0e5de1f5cd1044b11670`
- i005 `d5550106b02268abbe2276696b6c2afa19d2a7fa2ea9198f62d962fac4a0c463`
- i006 `b74660180b507099c4276f46192d1e7dd4bcf9b73171a45ade8ec4b4661569da`
- i007 `c0aad3b3f2e00b4088e7c882f64be7934f992bccc3e30debe452eb7b35b49c87`
- i008 `7042fc04f115a05e3160fd37fec57c4b0de6cc984a409d6bc5b2bf73b89030f5`

## Repository size

Files submitted: `main.ts` (36,458 bytes), `README.md`, `LICENSE`,
`.makefun/owner.json` (57 bytes), `BUILD-REPORT.md`. Total well under the
1 MiB cap.

## How to reproduce

```sh
# run the entry on the practice set
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out-mine \
  node main.ts

# score it
MAKEFUN_OUTPUT_DIR=/tmp/out-mine \
MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
MAKEFUN_SCORES_DIR=/tmp/scores-mine \
  node <kit>/program/scorer/score.ts
```

## Notes

- The tRNS key is only used when no pixel carries partial alpha. The alpha
  instances (i003, i007) have soft shadows (74,276 / 55,066 partial-alpha
  pixels), so they fall back to RGBA; a tRNS key there would change pixels
  and score 0.
- The DP optimal parse runs only on filtered channel streams (where it was
  measured to win); on unfiltered (fixed-0) and palette streams the lazy
  deep-chain parse wins instead, so the DP is skipped there.
- Every parse tried is encoded and the smallest encoding is kept; a refined
  parse is not assumed to beat the first one.
