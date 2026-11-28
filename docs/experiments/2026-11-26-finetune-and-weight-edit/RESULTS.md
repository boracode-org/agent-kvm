# Results: fine-tune and weight-edit study (2026-11-26)

Primary metric: recall at precision 0.70 or better, content area (5 to 92 percent of frame height), 54 real frames from one Mac, 24 apps, 3 app-grouped folds, IoU 0.5. Reports are in `results/reports/`.

## What ran

| Arm | What it is | Score | Verdict |
|---|---|---|---|
| W0 | start weights θ0 (public data only: GroundCUA, then Screen2AX) | 0.027 | worse than baseline |
| Z1b | θ0 plus a random step of half the fine-tune's size per tensor (seed 0) | 0.003 | worse |
| Z1d | θ0 plus a random step of the fine-tune's full size per tensor (seed 0) | 0.004 | worse |
| W1a | θ0 + 0.25 (θ1 − θ0) | 0.066 | worse |
| W1b | θ0 + 0.5 (θ1 − θ0) | 0.195 | worse |
| W1c | θ0 + 0.75 (θ1 − θ0) | 0.795 | worse |
| W1d | α 1.0, the fine-tuned fold models (no-op control) | 0.862 | equals baseline exactly |
| B0 | baseline: per-fold fine-tune on the real frames | 0.862 | |
| W2a | extrapolation, α 1.25 | 0.536 | worse |
| W2b | extrapolation, α 1.5 | 0.455 | worse |
| W3 | soup, mean of the three fold models | 0.951 | upper bound only: each fold model saw the other folds' test frames |

## Existing GUI detectors, untrained on our frames (T-2618)

Weights pinned and hash-checked (UI-DETR-1 at revision 0f0dda5, RF-DETR Medium, resolution 1600; GPA-GUI-Detector at d04be6b, YOLO, imgsz 1280), run on the same three folds' test frames. Roles are ignored by the scorer. Content area, 54 frames:

| Model | most it finds (recall at its lowest threshold) | precision there | primary metric |
|---|---|---|---|
| UI-DETR-1 | 0.516 | 0.139 | 0.0 |
| GPA-GUI-Detector | 0.431 | 0.105 | 0.0 |
| our start weights θ0 | 0.380 | 0.066 | 0.027 |
| our fine-tuned folds | 0.944 | 0.170 | 0.862 |

Neither existing model reaches precision 0.70 at any threshold, so both score 0 on the primary metric. That is partly unfair to them: they box every UI element (text, images, icons) while our labels cover four control roles, so their extra boxes count as false. Recall is the fair comparison, and there the fine-tune finds 0.944 of our controls against 0.52 at most for the best existing detector. Box conventions also differ (an icon box versus the whole button), which IoU 0.5 punishes; that is untested.

## What it means

- The gain comes from fine-tuning on real frames: 0.027 before, 0.862 after.
- The direction matters, not the size of the change. Moving the same distance in a random direction leaves the model at its starting level or slightly below (0.003 and 0.004 against 0.027). Moving half that distance along the real fine-tune already reaches 0.195.
- No weight edit beat the plain fine-tune. Stopping short loses, and going past it (extrapolation) loses.
- The soup's 0.951 is not a result. It leaks test frames.

## Limits

- **Noise floor unmeasured.** The baseline repeats (B0b, B0c) did not run, so every verdict uses a floor of 0. That matters most for W1c (0.795), which may sit within run-to-run noise of the baseline.
- **One random seed**, at two step sizes (Z1a and Z1c not run).
- **Training arms not run.** The training machine's GPU (an AMD Strix Halo) stopped our training three times: twice at the 85 °C guard and once at the 90 °C guard the operator set on 2026-11-26. The edge temperature jumped from 64 to 93 °C within one 16-second sample at 80 to 88 W. The recipe arms in `PRIOR-ART.md` (R1 to R5) and the noise-floor repeats wait for a node with cooling headroom.
- One Mac, one labeller for most frames, 54 frames.
